"use client";

/**
 * **Working**: a project's group of what is not finished. First the starts on
 * their way, then the teams and the runs at work, then what was stopped halfway
 * (paused, or a draft), and last what waits its turn, marked Next, with its
 * place. Each is one line with its agents small on it (`AgentsMark`); the line
 * opens the run or the team, and the large chart is there.
 *
 * It reads nothing on a clock of its own: the boards and the runs are the
 * app's. A start on its way is a line before it is a run
 * (src/lib/coding-start-phase.ts): "Starting…" and the step it is on, from the
 * moment the request reached the box; one the box refused stays with its reason
 * for a while. A team on its way to its first worker names its step the same way.
 */

import type { ReactNode } from "react";
import { useT } from "@/lib/i18n";
import { isFinishing, isLive, type CodingRunStatus } from "@/lib/coding-agent-status";
import { runModelId } from "@/lib/coding-model-names";
import { runRecordStartStep, teamStartStep, type CodingStartView, type RunCardStartStep, type TeamStartStep } from "@/lib/coding-start-phase";
import { runBefore, taskProgress } from "@/lib/coding-agent-graph";
import { estimateRunProgress } from "@/lib/coding-agent-progress";
import CodingAgentDiagram, { AgentsMark, type DiagramRun } from "./CodingAgentDiagram";
import { describeStep } from "./CodingRunTimeline";
import { isTeamActive, type TeamView } from "./CodingTeamPage";
import { Section, Status, Tag } from "./kit";
import { checksWord, isBoxOwn, Job, ModelName, RunStatus, shapeName, statusKey, TeamStatus, teamModelIds, workName } from "./coding/parts";
import { aboutLeft, spell } from "./coding/model";

/** A run as home reads it: the diagram's run and its place in the queue. */
export interface LiveRun extends DiagramRun {
  queued?: { at?: number; position?: number } | null;
  permissionDenials?: number;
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
export function RunAgentsDiagram({ run, runs = [], listed, onOpenRun, onChanged, refreshKey }: {
  run: LiveRun;
  /** Every run on record: whoever came after this one is among them. */
  runs?: readonly LiveRun[];
  /** The ones the box still lists (CodingAgentDiagram). */
  listed?: readonly { id: string }[];
  onOpenRun: (id: string) => void;
  onChanged?: () => void;
  refreshKey?: unknown;
}) {
  const { t } = useT();
  const alone = !runHasHelpers(run);
  if (run.team && alone) return null;
  const about = alone ? runBefore(run, runs) : run;
  // No figures over the chart: the page's own figures hold those numbers.
  return (
    <div data-testid="coding-agent-run-helpers" data-kind="run">
      <Section title={t("codingAgent.app.whoDoesWhat")} about={t("codingAgent.app.agentsAbout")}>
        <div className="co-chart">
          <CodingAgentDiagram source={{ kind: "run", run: about, runs }} listed={listed} current={run.id} onOpenRun={onOpenRun} onChanged={onChanged} refreshKey={refreshKey} figures={false} legend={false} testId="coding-agent-run-diagram" />
        </div>
      </Section>
    </div>
  );
}

export default function CodingAgentLiveAgents({ runs, all = runs, teams, starts = [], now, title, onOpenRun, onOpenTeam, runDo, teamDo, runTitle, whereRun, whereTeam, whereStart, detail, children }: {
  runs: LiveRun[];
  /** Every run on record, where `runs` is only the ones to list: whoever came after a run is among them. */
  all?: readonly LiveRun[];
  teams: TeamView[];
  /** The runs list's `starting`: starts on their way, and the ones the box refused. */
  starts?: CodingStartView[];
  /** The app's clock, for a start's elapsed time and a run's bar; without it neither is shown. */
  now?: number;
  /** The group's name, where the page counts what is in it. */
  title?: ReactNode;
  onOpenRun: (id: string) => void;
  /** Open a team's own page. */
  onOpenTeam: (team: TeamView) => void;
  /** The one thing each line offers. */
  runDo?: (run: LiveRun) => ReactNode;
  teamDo?: (team: TeamView) => ReactNode;
  /** What a run is called, where the app knows better than its task's first line. */
  runTitle?: (run: LiveRun) => string;
  /** The project each works in, on a page of more than one. */
  whereRun?: (run: LiveRun) => string | null | undefined;
  whereTeam?: (team: TeamView) => string | null | undefined;
  whereStart?: (start: CodingStartView) => string | null | undefined;
  /** A line more on each: where it works, for how long, its checks, and what a team is at. */
  detail?: boolean;
  /** Lines of the page's own, under these. */
  children?: ReactNode;
}) {
  const { t, locale } = useT();
  const runOf = (id: string) => all.find((r) => r.id === id);
  // A run a team spawned is drawn in its team's chart, never twice.
  const inTeam = new Set<string>();
  for (const team of teams) for (const r of team.runs ?? []) inTeam.add(r.id);
  const solo = (r: LiveRun) => !inTeam.has(r.id) && !teams.some((team) => team.id === r.team?.id);
  const liveTeams = teams.filter((x) => isTeamActive(x.status));
  const liveRuns = runs.filter((r) => (isLive(r.status) || isFinishing(r.status)) && solo(r));
  const heldRuns = runs.filter((r) => (r.status === "paused" || r.status === "draft") && solo(r));
  const queuedTeams = teams.filter((x) => x.status === "queued").sort((a, b) => (a.queuePosition ?? 0) - (b.queuePosition ?? 0));
  const queuedRuns = runs.filter((r) => r.status === "queued" && solo(r)).sort((a, b) => (a.queued?.position ?? 0) - (b.queued?.position ?? 0));
  // A start whose record is listed is the record's row.
  const listed = new Set(all.map((r) => r.id));
  const shownStarts = starts.filter((x) => !listed.has(x.id));
  const startsOnWay = shownStarts.filter((x) => x.failedAt === null);
  const startsFailed = shownStarts.filter((x) => x.failedAt !== null);
  const atWork = liveTeams.length + liveRuns.length + startsOnWay.length;
  const waiting = queuedTeams.length + queuedRuns.length;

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
  /** Where, for how long, and what else is told first (`detail`). */
  const lead = (...facts: (string | null | undefined | false)[]) => detail && facts.some(Boolean) && <span className="co-lead">{facts.filter(Boolean).join(" · ")}</span>;
  const since = (from: number) => now !== undefined && spell(now - from, locale);
  /** It has not started: it does by itself, when there is room. */
  const next = <Tag>{t("codingAgent.app.nextTag")}</Tag>;

  const teamLine = (team: TeamView) => {
    const p = taskProgress(team), active = isTeamActive(team.status), step = teamStartStep(team), at = whereTeam?.(team), where = !detail && at;
    const doing = detail && active ? team.tasks.filter((x) => x.status === "in_progress").map((x) => workName(t, { task: x.task_description }, 60)) : [];
    return (
      <Job
        key={team.id} mark={<AgentsMark source={{ kind: "team", team }} runOf={runOf} />} title={workName(t, team)} sub={team.subtitle} testId={`coding-agent-live-team-${team.id}`} openId={`coding-agent-live-open-team-${team.id}`}
        data={{ "data-item": team.id, "data-kind": "team", "data-queued": team.status === "queued" ? "true" : undefined }}
        tag={!detail && team.status === "queued" && next}
        status={<TeamStatus team={team} testId={`coding-agent-live-status-${team.id}`} />}
        says={step ? <>{lead(at)}{stepLine(`coding-agent-live-team-step-${team.id}`, teamStepWord[step], team.id, team.createdAt)}{p.total > 0 && <> · {t("codingAgent.app.parts", { done: p.accepted, total: p.total })}</>}</> : (
          <>
            {lead(at, active && since(team.createdAt))}
            {doing.length > 0 && <span data-testid={`coding-agent-live-now-${team.id}`}>{t("codingAgent.rowNow", { step: doing.slice(0, 2).join(", ") })}{doing.length > 2 && ` +${doing.length - 2}`} · </span>}
            {where && <>{where} · </>}<span data-testid={`coding-agent-live-shape-${team.id}`}>{shapeName(t, { kind: "team", team }) ?? t("codingAgent.app.team")}</span>{p.total > 0 && <> · {t("codingAgent.app.parts", { done: p.accepted, total: p.total })}</>}
            {teamModelIds(team, runOf).length > 0 && <> · <ModelName ids={teamModelIds(team, runOf)} testId={`coding-agent-live-model-${team.id}`} /></>}
          </>
        )}
        far={active && p.total > 0 ? (p.accepted / p.total) * 100 : null} action={teamDo?.(team)} onOpen={() => onOpenTeam(team)}
      />
    );
  };
  const runLine = (run: LiveRun) => {
    const steps = run.progress ?? [], last = run.status === "running" && steps.length > 0 ? steps[steps.length - 1] : null;
    const startStep = runRecordStartStep(run), at = whereRun?.(run), where = !detail && at;
    // What it will run on is read when it starts, and may have changed by then.
    const started = run.status !== "queued" && run.status !== "draft", model = started ? runModelId(run) : null;
    const source = { kind: "run", run, runs: all } as const, shape = shapeName(t, source);
    const far = isLive(run.status) && now !== undefined ? estimateRunProgress(run, now) : null;
    return (
      <Job
        key={run.id} mark={<AgentsMark source={source} />} title={runTitle?.(run) ?? workName(t, run)} sub={isBoxOwn(run as Parameters<typeof isBoxOwn>[0]) ? undefined : run.subtitle} testId={`coding-agent-live-run-${run.id}`} openId={`coding-agent-live-open-run-${run.id}`}
        data={{ "data-item": run.id, "data-kind": "run", "data-queued": run.status === "queued" ? "true" : undefined }}
        tag={!detail && run.status === "queued" && next}
        status={<RunStatus run={run as Parameters<typeof RunStatus>[0]["run"]} testId={`coding-agent-live-status-${run.id}`} />}
        says={startStep ? <>{lead(at)}{stepLine(`coding-agent-live-run-step-${run.id}`, runStepWord[startStep], run.id, run.startedAt)}</> : (
          <span data-testid={`coding-agent-live-meta-${run.id}`}>
            {lead(at, isLive(run.status) && since(run.startedAt), checksWord(t, run as Parameters<typeof checksWord>[1]))}
            {last ? <span data-testid={`coding-agent-live-now-${run.id}`}>{t("codingAgent.rowNow", { step: describeStep(t, last).label })}</span> : null}
            {where && <>{last && " · "}{where}</>}
            {shape && <span data-testid={`coding-agent-live-shape-${run.id}`}>{(last || where) && " · "}{shape}</span>}
            {!started && run.source && <>{(where || shape) && " · "}{t(run.source === "owner" ? "codingAgent.startedByOwner" : "codingAgent.startedByAgent")}</>}
            {started && (model || run.effort) && <>{(last || where || shape) && " · "}<ModelName ids={model ? [model] : []} run={run} testId={`coding-agent-live-model-${run.id}`} /></>}
            {(run.permissionDenials ?? 0) > 0 && <span className="co-warn"> · {t("codingAgent.app.denied", { n: run.permissionDenials! })}</span>}
          </span>
        )}
        far={far?.fraction == null ? null : far.fraction * 100} left={far?.etaMs == null ? null : t("codingAgent.app.left", { time: aboutLeft(far.etaMs, locale) })}
        action={runDo?.(run)} onOpen={() => onOpenRun(run.id)}
      />
    );
  };
  /** A start before its record: "Starting…" and its step, or, refused, the reason. */
  const startLine = (start: CodingStartView) => {
    const failed = start.failedAt !== null;
    return (
      <Job
        key={`start-${start.id}`} icon={start.kind === "team" ? "groups" : "smart_toy"} title={workName(t, start)} sub={start.subtitle} testId={`coding-agent-live-start-${start.id}`}
        data={{ "data-kind": start.kind, "data-step": failed ? "failed" : start.step }}
        status={<Status tone={failed ? "bad" : "busy"}>{t(failed ? "codingAgent.start.failed" : "codingAgent.start.starting")}</Status>}
        says={<>{lead(whereStart?.(start))}{failed ? <span className="co-bad" data-testid={`coding-agent-live-start-error-${start.id}`}>{start.error}</span> : stepLine(`coding-agent-live-start-step-${start.id}`, runStepWord[start.step], start.id, start.requestedAt)}</>}
      />
    );
  };

  if (atWork + waiting + startsFailed.length + heldRuns.length === 0 && !children) return null;
  return (
    <div data-testid="coding-agent-live-agents" data-live={atWork} data-queued={waiting || undefined}>
      <Section title={title ?? t("codingAgent.app.working")}>
        <ul className="co-jobs">{[...startsOnWay, ...startsFailed].map(startLine)}{liveTeams.map(teamLine)}{liveRuns.map(runLine)}{heldRuns.map(runLine)}{queuedTeams.map(teamLine)}{queuedRuns.map(runLine)}{children}</ul>
      </Section>
    </div>
  );
}
