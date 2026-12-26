"use client";

/**
 * **At work now**: what the Coding Agent opens on (the owner's brief,
 * 2026-10-12: "when you open it we first must see the agents, like a chart").
 *
 * The chart is drawn ONLY where there are agents to draw: a team at work, or a
 * run that sent helpers out, has it under its line, compact (the same
 * CodingAgentDiagram the Team page draws large); a run on its own is a line,
 * its agents small on it (`AgentsMark`). What waits its turn is a line with its place. With
 * nothing at work, the newest thing that was is one line. With nothing ever
 * run, one sentence and the way to the chat.
 *
 * It reads nothing on a clock of its own: the boards and the runs are the
 * app's. A start on its way is a line before it is a run
 * (src/lib/coding-start-phase.ts): "Starting…" and the step it is on, from the
 * moment the request reached the box; one the box refused stays with its reason
 * for a while. A team on its way to its first worker names its step the same way.
 */

import type { ReactNode } from "react";
import { useT } from "@/lib/i18n";
import { isLive, type CodingRunStatus } from "@/lib/coding-agent-status";
import { runModelId } from "@/lib/coding-model-names";
import { runRecordStartStep, teamStartStep, type CodingStartView, type RunCardStartStep, type TeamStartStep } from "@/lib/coding-start-phase";
import { taskProgress } from "@/lib/coding-agent-graph";
import { taskTitle } from "@/lib/task-title";
import { estimateRunProgress } from "@/lib/coding-agent-progress";
import CodingAgentDiagram, { AgentsMark, type DiagramRun } from "./CodingAgentDiagram";
import { describeStep } from "./CodingRunTimeline";
import { isTeamActive, type TeamView } from "./CodingTeamPage";
import { Button, Fold, Section, State, Status } from "./kit";
import { Job, ModelName, RunStatus, shapeName, statusKey, TeamStatus, teamModelIds } from "./coding/parts";
import { aboutLeft, spell } from "./coding/model";

/** A run as home reads it: the diagram's run and its place in the queue. */
export interface LiveRun extends DiagramRun {
  queued?: { at?: number; position?: number } | null;
}

/** The catalogue key of a run's status word: `gave_up` is camelCased there. */
export const runStatusKey = (status: CodingRunStatus): string => statusKey(status);

/** Whether a run sent any helper out: the one case a solo run draws a chart under its line for. */
export function runHasHelpers(run: Pick<LiveRun, "subagents" | "activeSubagents">): boolean {
  return (run.subagents?.length ?? 0) > 0 || (run.activeSubagents?.length ?? 0) > 0;
}

/**
 * The run page's chart: the run, the helpers it sent out and whoever looks at
 * its work after it, the ones still to come dashed; its shape and why under it.
 * On the page of a run the box started about another, that other run's chart,
 * with this one marked. NOTHING for a team member without helpers: its team's
 * chart is on the Team page, which the member's page leads to.
 */
export function RunAgentsDiagram({ run, runs = [], onOpenRun, onChanged, refreshKey }: {
  run: LiveRun;
  /** Every run on record: whoever came after this one is among them. */
  runs?: readonly LiveRun[];
  onOpenRun: (id: string) => void;
  onChanged?: () => void;
  refreshKey?: unknown;
}) {
  const { t } = useT();
  const alone = !runHasHelpers(run), of = run.reviewOf ?? run.acceptanceOf ?? run.reviewLoopOf;
  if (run.team && alone) return null;
  const about = (alone && of && runs.find((r) => r.id === of)) || run;
  // No figures over the chart: the page's own figures hold those numbers.
  return (
    <div data-testid="coding-agent-run-helpers" data-kind="run">
      <Section title={t("codingAgent.app.whoDoesWhat")} about={t("codingAgent.app.agentsAbout")}>
        <div className="co-chart">
          <CodingAgentDiagram source={{ kind: "run", run: about, runs }} current={run.id} onOpenRun={onOpenRun} onChanged={onChanged} refreshKey={refreshKey} figures={false} legend={false} testId="coding-agent-run-diagram" />
        </div>
      </Section>
    </div>
  );
}

export default function CodingAgentLiveAgents({ runs, all = runs, teams, starts = [], now, onOpenRun, onOpenTeam, onAsk, onChanged, refreshKey, runDo, teamDo, runTitle, whereRun, whereTeam }: {
  runs: LiveRun[];
  /** Every run on record, where `runs` is only the ones to list: whoever came after a run is among them. */
  all?: readonly LiveRun[];
  teams: TeamView[];
  /** The runs list's `starting`: starts on their way, and the ones the box refused. */
  starts?: CodingStartView[];
  /** The app's clock, for a start's elapsed time and a run's bar; without it neither is shown. */
  now?: number;
  onOpenRun: (id: string) => void;
  /** Open a team's own page. */
  onOpenTeam: (team: TeamView) => void;
  /** The way to the chat when nothing has ever run: absent on `/app/coding`, where no desktop listens. */
  onAsk?: () => void;
  onChanged?: () => void;
  refreshKey?: unknown;
  /** The one thing each line offers. */
  runDo?: (run: LiveRun) => ReactNode;
  teamDo?: (team: TeamView) => ReactNode;
  /** What a run is called, where the app knows better than its task's first line. */
  runTitle?: (run: LiveRun) => string;
  /** The project each works in. */
  whereRun?: (run: LiveRun) => string | null | undefined;
  whereTeam?: (team: TeamView) => string | null | undefined;
}) {
  const { t, locale } = useT();
  const runOf = (id: string) => runs.find((r) => r.id === id);
  // A run a team spawned is drawn in its team's chart, never twice.
  const inTeam = new Set<string>();
  for (const team of teams) for (const r of team.runs ?? []) inTeam.add(r.id);
  const solo = (r: LiveRun) => !r.team && !inTeam.has(r.id);
  const liveTeams = teams.filter((x) => isTeamActive(x.status));
  const liveRuns = runs.filter((r) => isLive(r.status) && solo(r));
  const queuedTeams = teams.filter((x) => x.status === "queued").sort((a, b) => (a.queuePosition ?? 0) - (b.queuePosition ?? 0));
  const queuedRuns = runs.filter((r) => r.status === "queued" && solo(r)).sort((a, b) => (a.queued?.position ?? 0) - (b.queued?.position ?? 0));
  // A start whose record is listed is the record's row.
  const listed = new Set(runs.map((r) => r.id));
  const shownStarts = starts.filter((x) => !listed.has(x.id));
  const startsOnWay = shownStarts.filter((x) => x.failedAt === null);
  const startsFailed = shownStarts.filter((x) => x.failedAt !== null);
  const atWork = liveTeams.length + liveRuns.length + startsOnWay.length;
  const waiting = queuedTeams.length + queuedRuns.length;

  // Nothing at work: the newest thing that was, as one line. What is held (paused, a draft) is no outcome.
  let latest: { kind: "team"; team: TeamView } | { kind: "run"; run: LiveRun } | null = null;
  if (atWork === 0) {
    const lastTeam = [...teams].filter((x) => x.status !== "queued").sort((a, b) => b.updatedAt - a.updatedAt)[0] ?? null;
    const lastRun = [...runs].filter((r) => solo(r) && r.status !== "draft" && r.status !== "queued" && r.status !== "paused").sort((a, b) => (b.completedAt ?? b.startedAt) - (a.completedAt ?? a.startedAt))[0] ?? null;
    if (lastTeam && (!lastRun || lastTeam.updatedAt >= (lastRun.completedAt ?? lastRun.startedAt))) latest = { kind: "team", team: lastTeam };
    else if (lastRun) latest = { kind: "run", run: lastRun };
  }

  // Literal keys, one per step: the catalogue sweep reads them where they are used.
  const runStepWord: Record<RunCardStartStep, string> = {
    checking: t("codingAgent.start.step.checking"),
    worktree: t("codingAgent.start.step.worktree"),
    launching: t("codingAgent.start.step.launching"),
    agent: t("codingAgent.start.step.agent"),
  };
  const teamStepWord: Record<TeamStartStep, string> = {
    planner_starting: t("codingAgent.start.team.plannerStarting"),
    planning: t("codingAgent.start.team.planning"),
    plan_ready: t("codingAgent.start.team.planReady"),
    worker_starting: t("codingAgent.start.team.workerStarting"),
  };
  /** The step it waits on, and how long it has been. */
  const stepLine = (testId: string, step: string, id: string, since: number | null) => (
    <span data-testid={testId} data-id={id}>{step}{since !== null && now !== undefined && <span aria-hidden="true"> · {spell(now - since, locale)}</span>}</span>
  );
  const chart = (source: Parameters<typeof CodingAgentDiagram>[0]["source"], id: string) => (
    <div className="co-under">
      <Fold plain open title={t("codingAgent.app.whoDoesWhat")}>
        <CodingAgentDiagram source={source} runOf={runOf} onOpenRun={onOpenRun} onChanged={onChanged} refreshKey={refreshKey} compact figures={false} legend={false} testId={`coding-agent-live-chart-${id}`} />
      </Fold>
    </div>
  );

  const teamLine = (team: TeamView) => {
    const p = taskProgress(team), active = isTeamActive(team.status), step = teamStartStep(team), where = whereTeam?.(team);
    return (
      <Job
        key={team.id} mark={<AgentsMark source={{ kind: "team", team }} runOf={runOf} />} title={taskTitle(team.goal, 120)} testId={`coding-agent-live-team-${team.id}`} openId={`coding-agent-live-open-team-${team.id}`}
        data={{ "data-kind": "team", ...(active ? { "data-shape": "team" } : { "data-plain": "true" }), "data-queued": team.status === "queued" ? "true" : undefined }}
        status={<TeamStatus team={team} testId={`coding-agent-live-status-${team.id}`} />}
        says={step ? stepLine(`coding-agent-live-team-step-${team.id}`, teamStepWord[step], team.id, team.createdAt) : (
          <>
            {where && <>{where} · </>}<span data-testid={`coding-agent-live-shape-${team.id}`}>{shapeName(t, { kind: "team", team }) ?? t("codingAgent.app.team")}</span>{p.total > 0 && <> · {t("codingAgent.app.parts", { done: p.accepted, total: p.total })}</>}
            {/* Only on a line: the chart names the model on every node. */}
            {!active && teamModelIds(team, runOf).length > 0 && <> · <ModelName ids={teamModelIds(team, runOf)} testId={`coding-agent-live-model-${team.id}`} /></>}
          </>
        )}
        far={active && p.total > 0 ? (p.accepted / p.total) * 100 : null} action={teamDo?.(team)} onOpen={() => onOpenTeam(team)}
      >{active && chart({ kind: "team", team }, team.id)}</Job>
    );
  };
  const runLine = (run: LiveRun) => {
    const steps = run.progress ?? [], last = run.status === "running" && steps.length > 0 ? steps[steps.length - 1] : null;
    const startStep = runRecordStartStep(run), helpers = isLive(run.status) && runHasHelpers(run), where = whereRun?.(run);
    // What it will run on is read when it starts, and may have changed by then.
    const started = run.status !== "queued", model = started ? runModelId(run) : null;
    const source = { kind: "run", run, runs: all } as const, shape = shapeName(t, source);
    const far = isLive(run.status) && now !== undefined ? estimateRunProgress(run, now) : null;
    return (
      <Job
        key={run.id} mark={<AgentsMark source={source} />} title={runTitle?.(run) ?? taskTitle(run.task, 120)} testId={`coding-agent-live-run-${run.id}`} openId={`coding-agent-live-open-run-${run.id}`}
        data={{ "data-kind": "run", ...(helpers ? { "data-shape": "run" } : { "data-plain": "true" }), "data-queued": run.status === "queued" ? "true" : undefined }}
        status={<RunStatus run={run as Parameters<typeof RunStatus>[0]["run"]} testId={`coding-agent-live-status-${run.id}`} />}
        says={startStep ? stepLine(`coding-agent-live-run-step-${run.id}`, runStepWord[startStep], run.id, run.startedAt) : (
          <>
            {last ? <span data-testid={`coding-agent-live-now-${run.id}`}>{t("codingAgent.rowNow", { step: describeStep(t, last).label })}</span> : null}
            {where && <>{last && " · "}{where}</>}
            {shape && <span data-testid={`coding-agent-live-shape-${run.id}`}>{(last || where) && " · "}{shape}</span>}
            {!helpers && started && (model || run.effort) && <>{(last || where || shape) && " · "}<ModelName ids={model ? [model] : []} run={run} testId={`coding-agent-live-model-${run.id}`} /></>}
          </>
        )}
        far={far?.fraction == null ? null : far.fraction * 100} left={far?.etaMs == null ? null : t("codingAgent.app.left", { time: aboutLeft(far.etaMs, locale) })}
        action={runDo?.(run)} onOpen={() => onOpenRun(run.id)}
      >{helpers && chart(source, run.id)}</Job>
    );
  };
  /** A start before its record: "Starting…" and its step, or, refused, the reason. */
  const startLine = (start: CodingStartView) => {
    const failed = start.failedAt !== null;
    return (
      <Job
        key={`start-${start.id}`} icon={start.kind === "team" ? "groups" : "smart_toy"} title={taskTitle(start.task, 120) || start.projectId || start.id} testId={`coding-agent-live-start-${start.id}`}
        data={{ "data-kind": start.kind, "data-step": failed ? "failed" : start.step }}
        status={<Status tone={failed ? "bad" : "busy"}>{t(failed ? "codingAgent.start.failed" : "codingAgent.start.starting")}</Status>}
        says={failed ? <span className="co-bad" data-testid={`coding-agent-live-start-error-${start.id}`}>{start.error}</span> : stepLine(`coding-agent-live-start-step-${start.id}`, runStepWord[start.step], start.id, start.requestedAt)}
      />
    );
  };

  const nothing = atWork === 0 && waiting === 0 && !latest && startsFailed.length === 0;
  const first = [...startsOnWay.map(startLine), ...startsFailed.map(startLine), ...liveTeams.map(teamLine), ...liveRuns.map(runLine)];
  return (
    <div className="co-stack" data-testid="coding-agent-live-agents" data-live={atWork} data-queued={waiting || undefined}>
      {first.length > 0 && <Section title={t("codingAgent.diagram.liveTitle")}><ul className="co-jobs">{first}</ul></Section>}
      {waiting > 0 && <Section title={t("codingAgent.app.next")} about={t("codingAgent.app.nextAbout")}><ul className="co-jobs">{queuedTeams.map(teamLine)}{queuedRuns.map(runLine)}</ul></Section>}
      {latest && <Section title={t("codingAgent.diagram.latestTitle")}><ul className="co-jobs">{latest.kind === "team" ? teamLine(latest.team) : runLine(latest.run)}</ul></Section>}
      {nothing && (
        <State icon="smart_toy" title={t("codingAgent.app.nothingTitle")} testId="coding-agent-live-empty" action={onAsk && <Button kind="main" icon="add" onClick={onAsk} testId="coding-agent-live-ask">{t("codingAgent.app.newTask")}</Button>}>{t("codingAgent.app.nothing")}</State>
      )}
    </div>
  );
}
