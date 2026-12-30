import type { CodingStartView } from "@/lib/coding-start-phase";
import type { DecisionEntry } from "@/lib/coding-decision-state";
import { HELP_ROUNDS_BEFORE_OWNER, type HelpRound } from "@/lib/coding-help-rounds";
import { isPrPending } from "@/lib/coding-pr-state";
import { isReviewPending } from "@/lib/coding-review-state";
import { isFinishing, isLive, isSettled } from "@/lib/coding-agent-status";
import { isTeamActive, type TeamView } from "../CodingTeamPage";
import { runBelongsTo, teamBelongsTo, type Project, type Run } from "./model";
import { isBoxOwn } from "./parts";

/**
 * A project's overview, as plain questions asked of the records: whose a run, a
 * team, a start or a question is, and which ONE of the four groups it stands
 * in. Pure: no React, no clock of its own, no fetch.
 */

/** What the window holds of the box: the runs with the older ones it asked for. */
export interface Work { runs: readonly Run[]; teams: readonly TeamView[]; starts: readonly CodingStartView[]; decisions: readonly DecisionEntry[]; projects: readonly Project[] }
/** A run on its own, or a team with everyone in it. */
export type Item = { kind: "run"; id: string; run: Run } | { kind: "team"; id: string; team: TeamView };

/** The team a run works for, while the box still lists it. */
export const teamOfRun = (run: Pick<Run, "id" | "team">, teams: readonly TeamView[]) => teams.find((x) => x.id === run.team?.id || (x.runs ?? []).some((r) => r.id === run.id));

/** A team's member works in a copy nobody lists: it is where its team is. */
export function projectOfRun(run: Run, { projects, teams }: Pick<Work, "projects" | "teams">): Project | null {
  const own = projects.find((x) => runBelongsTo(run, x));
  if (own) return own;
  const team = teamOfRun(run, teams);
  return team ? projectOfTeam(team, projects) : null;
}
export const projectOfTeam = (team: TeamView, projects: readonly Project[]): Project | null => projects.find((x) => teamBelongsTo(team, x)) ?? null;

export function projectOfStart(start: CodingStartView, projects: readonly Project[]): Project | null {
  return projects.find((x) => (start.projectId ? x.kind === "codeProject" && x.folder === start.projectId : x.directory === start.directory)) ?? null;
}

/** What a question is about. A member asks for its team: they are one line here. */
export function itemOfDecision(d: Pick<DecisionEntry, "runId" | "teamId">, { runs, teams }: Pick<Work, "runs" | "teams">): Item | null {
  const run = d.runId ? runs.find((r) => r.id === d.runId) : undefined;
  const team = d.teamId ? teams.find((x) => x.id === d.teamId) : run && teamOfRun(run, teams);
  return team ? { kind: "team", id: team.id, team } : run ? { kind: "run", id: run.id, run } : null;
}
export function projectOfDecision(d: Pick<DecisionEntry, "runId" | "teamId" | "projectId">, work: Pick<Work, "runs" | "teams" | "projects">): Project | null {
  const about = itemOfDecision(d, work);
  const at = about?.kind === "team" ? projectOfTeam(about.team, work.projects) : about ? projectOfRun(about.run, work) : null;
  // Its run was cleared since: the project it names is what is left to go by.
  return at ?? (d.projectId ? work.projects.find((x) => x.kind === "codeProject" && x.folder === d.projectId) ?? null : null);
}

/** One project's part of it all; with none, what belongs to no project on the list. */
export function workOf(work: Work, project: Project | null): Work {
  const here = (of: Project | null) => (of?.directory ?? null) === (project?.directory ?? null);
  return {
    projects: work.projects,
    runs: work.runs.filter((run) => here(projectOfRun(run, work))),
    teams: work.teams.filter((team) => here(projectOfTeam(team, work.projects))),
    starts: work.starts.filter((start) => here(projectOfStart(start, work.projects))),
    decisions: work.decisions.filter((d) => here(projectOfDecision(d, work))),
  };
}

/** Finished work is to be looked at until it is merged, and for a week at the longest. */
export const REVIEW_MS = 7 * 24 * 60 * 60 * 1000;

function runReady(run: Run, now: number): boolean {
  if (!isSettled(run.status) || isBoxOwn(run) || now - (run.completedAt ?? run.startedAt) >= REVIEW_MS || run.pr?.phase === "merged") return false;
  // Without a number none was opened: "blocked" is also a run whose checks failed, or that committed nothing.
  if (run.pr?.number && run.pr.phase !== "failed") return true;
  if (run.status !== "completed") return false;
  // On its branch and not in the project; else in it, and past the checks it had to pass — or taken as it is, which merges nothing (TASK-4087).
  return run.worktree?.result?.kind === "unmerged" || run.acceptance?.state === "passed" || run.acceptance?.state === "accepted" || run.finishSteps?.verdict === "passed";
}
function teamReady(team: TeamView, now: number): boolean {
  if (isTeamActive(team.status) || team.status === "queued" || now - (team.updatedAt ?? team.createdAt) >= REVIEW_MS || team.pr?.phase === "merged") return false;
  // Every part of a team that is done was looked at by its own reviewer, or the whole of it at the end.
  return (team.pr && team.pr.phase !== "failed") || (team.status === "done" && team.finalReview?.verdict !== "rejected");
}

export interface Groups {
  /** Open questions. What each is about stands nowhere else. */
  waiting: DecisionEntry[];
  /** The ones that had their answer. */
  answered: DecisionEntry[];
  /** Finished and not merged yet, or finished this week with its checks passed. */
  ready: Item[];
  /** At work, on its way, held halfway, and what waits its turn. */
  working: { runs: Run[]; teams: TeamView[]; starts: CodingStartView[] };
  /** The rest, with what the box started itself about any of it. */
  done: { runs: Run[]; teams: TeamView[] };
}

const over = (item: Item) => (item.kind === "run" ? item.run.completedAt ?? item.run.startedAt : item.team.updatedAt ?? item.team.createdAt);

export function groupWork(here: Work, all: Work, now: number): Groups {
  const waiting = here.decisions.filter((d) => d.status === "open");
  const asks = new Set(waiting.map((d) => itemOfDecision(d, all)?.id));
  const member = (run: Run) => Boolean(run.team) || Boolean(teamOfRun(run, all.teams));
  const out: Groups = { waiting, answered: here.decisions.filter((d) => d.status === "closed"), ready: [], working: { runs: [], teams: [], starts: here.starts.filter((start) => !all.runs.some((run) => run.id === start.id)) }, done: { runs: [], teams: [] } };
  for (const run of here.runs) {
    if (asks.has(run.id)) continue;
    // At work for a team that is off the list by now: nothing else here stands for it.
    if (!isSettled(run.status)) { if (!teamOfRun(run, all.teams)) out.working.runs.push(run); } else if (!member(run) && runReady(run, now)) out.ready.push({ kind: "run", id: run.id, run });
    else out.done.runs.push(run);
  }
  for (const team of here.teams) {
    if (asks.has(team.id)) continue;
    if (isTeamActive(team.status) || team.status === "queued") out.working.teams.push(team);
    else if (teamReady(team, now)) out.ready.push({ kind: "team", id: team.id, team });
    else out.done.teams.push(team);
  }
  out.ready.sort((a, b) => over(b) - over(a));
  return out;
}

/** How many of a group's lines are work of its own, for the number beside its name. A team of one agent names its run, the run not its team. */
export const countOf = (groups: Groups, teams: readonly TeamView[] = []) => ({
  waiting: groups.waiting.length,
  ready: groups.ready.length,
  working: groups.working.runs.length + groups.working.teams.length + groups.working.starts.length,
  done: groups.done.teams.length + groups.done.runs.filter((run) => !isBoxOwn(run) && !run.team && !teamOfRun(run, teams)).length,
});

/** A line of the first tab's Review: it waits for the owner, or it is being checked. No `item`: the question is about something older than the lists. */
export interface Reviewed { item: Item | null; waits: boolean; asks: DecisionEntry[] }
/** The first tab: all projects at once, each run and each team in ONE of the four. */
export interface Now {
  running: Groups["working"];
  /** What the box starts, or goes on with, by itself. */
  queued: Groups["working"];
  review: Reviewed[];
  /** Over, however it ended, with the starts the box refused. */
  done: Groups["working"];
}

/** Paused until an account is back: the box goes on with it by itself. */
const resumesItself = (run: Run) => run.status === "paused" && run.pauseReason?.kind === "allowance" && run.pauseReason.meter === "anthropic";
/** Nobody but the owner sets it going. */
const isHeldBack = (run: Run) => run.status === "draft" || (run.status === "paused" && !resumesItself(run));

/** What stands for a run: its team, the run it checks, or the run itself. Null: what it checks is on no list. */
function lineOf(run: Run, work: Pick<Work, "runs" | "teams">, from: readonly string[] = []): Item | null {
  const team = teamOfRun(run, work.teams), of = run.reviewOf ?? run.acceptanceOf ?? run.reviewLoopOf;
  if (team) return { kind: "team", id: team.id, team };
  if (!of) return { kind: "run", id: run.id, run };
  const about = from.includes(of) ? undefined : work.runs.find((r) => r.id === of);
  return about ? lineOf(about, work, [...from, run.id]) : null;
}
/** Whose line a question stands on: its team's, its run's, or that of the run which the one that asks checks. */
function lineOfDecision(d: DecisionEntry, work: Pick<Work, "runs" | "teams">): Item | null {
  const about = itemOfDecision(d, work);
  return about?.kind === "run" ? lineOf(about.run, work) : about;
}
/** The questions that the page of a run or a team shows: its own, and every one its line stands for. */
export const asksOf = (id: string, work: Pick<Work, "runs" | "teams" | "decisions">) => work.decisions.filter((d) => d.runId === id || d.teamId === id || lineOfDecision(d, work)?.id === id);

export function groupNow(work: Work, now: number): Now {
  const { runs, teams } = work;
  const out: Now = { running: { runs: [], teams: [], starts: [] }, queued: { runs: [], teams: [], starts: [] }, review: [], done: { runs: [], teams: [], starts: [] } };
  const asks = new Map<string, DecisionEntry[]>();
  for (const d of work.decisions.filter((x) => x.status === "open")) {
    const line = lineOfDecision(d, work);
    if (line) asks.set(line.id, [...(asks.get(line.id) ?? []), d]); else out.review.push({ item: null, waits: true, asks: [d] });
  }
  // A checker at work, or one that waits for the owner, is told on the line of what it checks (the box lists the two together), and has none of its own. So is a team's member that waits.
  const checked = new Set<string>(), stuck = new Set<string>();
  for (const run of runs) {
    const about = (isBoxOwn(run) || run.team) && !isSettled(run.status) && lineOf(run, work);
    if (about) (isHeldBack(run) ? stuck : checked).add(about.id);
  }
  const look = (item: Item, waits: boolean) => out.review.push({ item, waits, asks: asks.get(item.id) ?? [] });
  for (const run of runs) {
    const item: Item = { kind: "run", id: run.id, run };
    if (lineOf(run, work)?.id !== run.id) continue;
    // Its team is off the list: a line of its own only while it works or asks.
    if (run.team && isSettled(run.status) && !asks.has(run.id)) continue;
    if (asks.has(run.id) || isHeldBack(run)) look(item, true);
    else if (run.status === "queued" || resumesItself(run)) out.queued.runs.push(run);
    else if (isLive(run.status)) out.running.runs.push(run);
    else if (stuck.has(run.id)) look(item, true);
    else if (isFinishing(run.status) || checked.has(run.id) || (run.status === "completed" && (run.chainOpen || isReviewPending(run.review) || isPrPending(run.pr) || run.acceptance?.state === "checking" || run.acceptance?.state === "fixing"))) look(item, false);
    // Finished, and its work is not in the project: merging it is the owner's.
    else if (runReady(run, now) && (run.pr?.number || run.worktree?.result?.kind === "unmerged")) look(item, true);
    else out.done.runs.push(run);
  }
  for (const team of teams) {
    const item: Item = { kind: "team", id: team.id, team };
    if (asks.has(team.id) || (stuck.has(team.id) && isTeamActive(team.status))) look(item, true);
    else if (team.status === "queued") out.queued.teams.push(team);
    else if (team.status === "reviewing") look(item, false);
    else if (isTeamActive(team.status)) out.running.teams.push(team);
    else if (team.pr && team.pr.phase !== "failed" && teamReady(team, now)) look(item, true);
    else out.done.teams.push(team);
  }
  for (const start of work.starts) if (!runs.some((run) => run.id === start.id)) (start.failedAt === null ? out.running : out.done).starts.push(start);
  const at = ({ item, asks: of }: Reviewed) => Math.max(item ? over(item) : 0, ...of.map((d) => d.createdAt));
  out.review.sort((a, b) => Number(b.waits) - Number(a.waits) || at(b) - at(a));
  return out;
}

/** A task that got stuck, once, however often the assistant helped it. */
export interface Helped {
  item: Item;
  /** Each time it was helped, oldest first. */
  rounds: readonly HelpRound[];
  /** How it stands now, or how it ended. */
  ended: "solved" | "working" | "open" | "owner" | "stopped" | "merged";
  /** Helped as often as it takes to tell the owner, and still not cleared. */
  hard: boolean;
}

/** A team that ended with its rounds used up: a task at its limit, a pull request still red, or work rejected. */
const teamCapped = (team: TeamView) => Boolean(team.fixCap) || team.pr?.phase === "failed" || team.tasks.some((x) => x.status === "rejected");

/** How it stands now is the record's word; the last round, which says how the help ended, comes after it: whoever took the task on or settled it since wrote nothing there. */
function endOf(item: Item, last: HelpRound): Helped["ended"] {
  const cleared = last.outcome === "cleared";
  if ((item.kind === "run" ? item.run : item.team).pr?.phase === "merged") return "merged";
  if (item.kind === "run") {
    const { status, review, acceptance, fixRounds } = item.run;
    if (status === "stopped") return "stopped";
    const checked = acceptance?.state === "checking" || acceptance?.state === "fixing";
    if (status !== "paused" && (last.outcome === "working" || !isSettled(status) || isReviewPending(review) || checked)) return "working";
    if (cleared || (status === "completed" && !fixRounds?.stop && acceptance?.state !== "failed" && review?.state !== "needs_owner" && review?.state !== "failed")) return "solved";
  } else {
    const { team } = item;
    // At its limit a team is `stopped` too: that is no Stop of the owner's.
    if (team.status === "stopped" && !team.fixCap) return "stopped";
    if (isTeamActive(team.status) || last.outcome === "working") return "working";
    if (cleared || (team.status === "done" && !teamCapped(team))) return "solved";
  }
  return last.outcome === "owner" ? "owner" : "open";
}

/** Whether the owner kept it ("Leave it to me", or Stop at its limit): on a team that shows as nobody being asked any more, once the questions were read (null: not yet). */
const ownerKept = (item: Item, decisions: Work["decisions"] | null) => item.kind === "run" ? Boolean(item.run.fixRounds?.stop?.ownerLeft)
  : teamCapped(item.team) && !item.team.capWake && decisions !== null && !decisions.some((d) => d.status === "open" && d.teamId === item.id);

/** What the assistant helped with, one entry for each run or team, the one helped last first. */
export function helpLog({ runs, teams, decisions }: Pick<Work, "runs" | "teams"> & { decisions: Work["decisions"] | null }): Helped[] {
  const items: Item[] = [...runs.map((run) => ({ kind: "run" as const, id: run.id, run })), ...teams.map((team) => ({ kind: "team" as const, id: team.id, team }))];
  return items.flatMap((item): Helped[] => {
    const rounds = (item.kind === "run" ? item.run : item.team).helpRounds ?? [];
    if (rounds.length === 0) return [];
    const is = endOf(item, rounds[rounds.length - 1]), kept = (is === "open" || is === "owner") && ownerKept(item, decisions);
    // Not `openHelpRounds`: that counts anew once the owner was told, and the task is as hard as before.
    const uncleared = rounds.slice(rounds.findLastIndex((r) => r.outcome === "cleared") + 1).filter((r) => r.outcome === "open" || r.outcome === "owner").length;
    return [{ item, rounds, ended: kept ? "owner" : is, hard: !kept && uncleared >= HELP_ROUNDS_BEFORE_OWNER && (is === "working" || is === "open" || is === "owner") }];
  }).sort((a, b) => b.rounds[b.rounds.length - 1].at - a.rounds[a.rounds.length - 1].at);
}
