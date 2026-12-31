"use client";

import type { ReactNode } from "react";
import { estimateRunProgress } from "@/lib/coding-agent-progress";
import { isLive, type CodingRunStatus } from "@/lib/coding-agent-status";
import { useT } from "@/lib/i18n";
import { shapeNameKey, shapeOf, type ShapeSource } from "@/lib/coding-agent-shape";
import { timeAgo } from "../clawkeep-ui";
import { AgentsMark, effortWord, type DiagramRun } from "../CodingAgentDiagram";
import { describeStep } from "../CodingRunTimeline";
import { isTeamActive, type TeamView } from "../CodingTeamPage";
import InstalledAppIcon from "../InstalledAppIcon";
import { Button, Icon, Note, Status, Tag, type Tone } from "../kit";
import { lastModelSegment } from "@/lib/chat-header-pills";
import type { RunMessage } from "@/lib/coding-run-messages";
import { codingModelName, runModelId, teamMemberModels, teamModelsLabel } from "@/lib/coding-model-names";
import { aboutLeft, duration, runBelongsTo, spell, teamBelongsTo, type Project, type Run, workName } from "./model";
import type { Actions, Trouble } from "./use-actions";
import type { Coding } from "./use-coding";
import type { Places } from "./use-places";
import type { OlderRuns } from "./use-project";

/** The app's pages take it from here, beside `runTitle`. */
export { workName };

/** What every page of the app is given: what is known, what can be done, and where to go. */
export interface App { c: Coding; a: Actions; p: Places; older: OlderRuns; standalone: boolean; /** The way to the chat's planner; absent where no chat listens. */ ask?: (about?: { project?: string; team?: boolean }) => void }

type Translate = (key: string, params?: Record<string, string | number>) => string;

// ── How a run or a team stands ──

const RUN_TONES: Partial<Record<CodingRunStatus, Tone>> = { running: "busy", finishing: "busy", completed: "good", failed: "bad", paused: "warn", gave_up: "warn" };
const TEAM_TONES: Partial<Record<TeamView["status"], Tone>> = { planning: "busy", working: "busy", reviewing: "busy", done: "good", failed: "bad" };
/** The catalogue key of a run's status word: `gave_up` is camelCased there. */
export const statusKey = (status: CodingRunStatus) => (status === "gave_up" ? "codingAgent.statusGaveUp" : `codingAgent.status${status.charAt(0).toUpperCase()}${status.slice(1)}`);

export function RunStatus({ run, testId }: { run: Pick<Run, "status" | "queued" | "acceptance">; testId?: string }) {
  const { t } = useT();
  return (
    <Status tone={RUN_TONES[run.status]} testId={testId}>
      {t(statusKey(run.status))}
      {/* Its checks failed and somebody took it as it is: never the same word as a run that passed. */}
      {run.acceptance?.accepted && ` · ${t(run.acceptance.accepted.by === "owner" ? "codingAgent.acceptedByYou" : "codingAgent.acceptedByAssistant")}`}
      {run.status === "queued" && run.queued?.position ? <span data-testid={testId && `${testId}-place`}> · {t("codingAgent.queuePosition", { n: run.queued.position })}</span> : null}
    </Status>
  );
}
export function TeamStatus({ team, testId }: { team: TeamView; testId?: string }) {
  const { t } = useT();
  return (
    <Status tone={TEAM_TONES[team.status]} testId={testId}>
      {t(`codingAgent.team.status.${team.status}`)}
      {team.status === "queued" && team.queuePosition ? <span data-testid={testId && `${testId}-place`}> · {t("codingAgent.team.queuePosition", { n: team.queuePosition })}</span> : null}
    </Status>
  );
}

/** A run the box started by itself about another run: its second look, its checks, an answer to a review. */
export const isBoxOwn = (run: Pick<Run, "reviewOf" | "acceptanceOf" | "reviewLoopOf">) => Boolean(run.reviewOf || run.acceptanceOf || run.reviewLoopOf);

/** What a run is called: its name, or, for one the box started itself, what it does about which. */
export function runTitle(t: Translate, run: Run, runs: readonly Run[], max = 120): string {
  const about = (id: string) => { const of = runs.find((r) => r.id === id); return of ? workName(t, of, 80) : id; };
  if (run.reviewOf) return t("codingAgent.app.secondLook", { task: about(run.reviewOf) });
  if (run.acceptanceOf) return t("codingAgent.app.checking", { task: about(run.acceptanceOf) });
  if (run.reviewLoopOf) return t("codingAgent.app.answering", { task: about(run.reviewLoopOf) });
  return workName(t, run, max);
}

/** Its pull request, in a word: what GitHub waits for, or that it waits for you. */
export function prWord(t: Translate, run: Pick<Run, "pr" | "review">): { says: string; tone?: "good" | "warn" } | null {
  const pr = run.pr;
  if (!pr || pr.phase === "failed") return null;
  if (pr.phase === "merged") return { says: t("codingAgent.prMerged"), tone: "good" };
  // Cleared by the review loop but not allowed to merge: green, not "needs you".
  if (run.review?.state === "clean") return { says: t("codingAgent.prClean"), tone: "good" };
  if (pr.phase === "blocked") return { says: t("codingAgent.prBlocked"), tone: "warn" };
  if (pr.phase === "review" && run.review) return { says: t("codingAgent.prReviewRound", { round: run.review.round, max: run.review.maxRounds }) };
  if (pr.phase === "waiting") return { says: t("codingAgent.prWaiting", { done: pr.checks.passed + pr.checks.failed, total: pr.checks.total }) };
  return { says: t("codingAgent.prOpening") };
}

/** Over, and its work is not in the project: on a pull request or a branch nobody merged, as far as the box knows. A finished one with no result on record says the same as on its page: not in it. */
const runUnmerged = (run: Run) => run.pr?.phase !== "merged" && ((run.pr?.number && run.pr.phase !== "failed") || (run.worktree && !run.worktree.branchRemoved && (run.worktree.result ? run.worktree.result.kind === "unmerged" : run.status === "completed")));
/** The same of a team: with no pull request, its finished work is on the team's own branch, where it has one. One that was stopped or failed left there what its finished tasks made. */
const teamUnmerged = (team: TeamView) => (team.pr ? team.pr.phase !== "merged" : Boolean(team.branch) && (team.status === "done" || team.tasks.some((x) => x.status === "complete")));

/** The checks it must pass, and how many of them it has: "Checks 2/5". Nothing where it has none. */
export function checksWord(t: Translate, run: Pick<Run, "acceptance">): string | null {
  const { checks = [], results = [] } = run.acceptance ?? {};
  return checks.length > 0 ? t("codingAgent.prWaiting", { done: checks.filter((x) => results.some((r) => r.id === x.id && r.result === "pass")).length, total: checks.length }) : null;
}

export function teamCount(team: TeamView): { done: number; total: number } {
  const tasks = team.tasks.filter((x) => x.status !== "retired");
  return { done: tasks.filter((x) => x.status === "complete" && (!x.review || x.review.verdict === "accepted")).length, total: tasks.length };
}

// ── One line of a list ──

/** A run or a team as one line: what it is, how it stands, and the one thing to do to it. The whole line opens it. */
export function Job({ icon, mark, title, sub, tag, status, says, far, left, action, onOpen, testId, openId, data, children }: {
  icon?: string; /** In place of the icon: a project's picture, or a run's or a team's agents. */ mark?: ReactNode; title: string; /** One line about it: a run's or a team's subtitle. */ sub?: string; tag?: ReactNode; status: ReactNode; says?: ReactNode; /** 0–100, where there is something honest to draw. */ far?: number | null; left?: string | null; action?: ReactNode; onOpen?: () => void; testId?: string; openId?: string; data?: Record<`data-${string}`, string | undefined>; children?: ReactNode;
}) {
  return (
    <li className="co-job" data-testid={testId} {...data}>
      <div className="co-line">
        {mark ?? (icon && <Icon name={icon} />)}
        <div className="co-says">
          <span className="co-name">{onOpen ? <button type="button" className="co-open" onClick={onOpen} title={title} data-testid={openId}>{title}</button> : <span className="co-open">{title}</span>}{tag && <> {tag}</>}</span>
          {sub && <span className="co-about co-gist">{sub}</span>}
          {says && <span className="co-about">{says}</span>}
          {typeof far === "number" && <span className="co-far"><span aria-hidden="true"><i style={{ width: `${Math.round(far)}%` }} /></span>{left && <small>{left}</small>}</span>}
        </div>
        <div className="co-side">{status}{action}{onOpen && <Icon name="chevron_right" />}</div>
      </div>
      {children}
    </li>
  );
}

/** How far a run is, as the line and its page both draw it. */
export function runFar(t: Translate, locale: string, run: Run, now: number): { far: number | null; left: string | null } {
  if (!isLive(run.status)) return { far: null, left: null };
  const is = estimateRunProgress(run, now);
  return { far: is.fraction == null ? null : is.fraction * 100, left: is.etaMs == null ? null : t("codingAgent.app.left", { time: aboutLeft(is.etaMs, locale) }) };
}

/** What a row runs on: "Opus 5.6", its whole name under the pointer; and how hard `run` thinks, where its record says. */
export function ModelName({ ids, run, testId }: { ids: readonly string[]; run?: Pick<DiagramRun, "effort" | "status">; testId?: string }) {
  const { t } = useT();
  const effort = effortWord(t, run);
  const names = [...new Set(ids.map(codingModelName))];
  if (names.length === 0 && !effort) return null;
  return (
    <>
      {names.length > 0 && <span title={ids.join(", ")} data-testid={testId}>{names.slice(0, 2).join(", ")}{names.length > 2 && ` +${names.length - 2}`}</span>}
      {effort && <span title={t("codingAgent.effortLabel")} data-testid={testId && `${testId}-effort`}>{names.length > 0 && " · "}{effort}</span>}
    </>
  );
}
/** The assistant's face beside its words. */
// eslint-disable-next-line @next/next/no-img-element -- a small picture of the app's own
export const Crab = () => <span className="co-crab"><img src="/clawbox-crab.png" alt="" /></span>;
/** What the assistant is called here. */
export const assistantOf = (app: App) => app.c.status?.assistantName || "ClawBox";
/** Who told a run something, where that was the assistant: "ClawBox · Opus 5.6 · Very high", with only what is known. */
export function SaidBy({ app, by }: { app: App; by: Pick<RunMessage, "model" | "effort"> }) {
  const { t } = useT();
  const { model, effort } = by;
  // The coding agent's own words for a level; the chat's for one only a chat has.
  const hard = effort && t(`${["low", "medium", "high", "xhigh", "max"].includes(effort) ? "codingAgent" : "chat"}.effort.${effort}`);
  return (
    <span className="k-small co-by">
      <strong>{assistantOf(app)}</strong>
      {model && <span title={model}> · {codingModelName(lastModelSegment(model))}</span>}
      {hard && <span title={t("codingAgent.effortLabel")}> · {hard}</span>}
    </span>
  );
}
/** How a row's agents are organised, in a word; nothing where the record does not say. */
export function shapeName(t: Translate, source: ShapeSource): string | null {
  const { id } = shapeOf(source);
  return id && t(shapeNameKey(id));
}
/** The models a team's members run on, the workers' first. */
export function teamModelIds(team: TeamView, runOf: (id: string) => Pick<Run, "id"> | undefined): string[] {
  const members = teamMemberModels(team, runOf as Parameters<typeof teamMemberModels>[1]);
  return teamModelsLabel(members, 9)?.ids ?? [];
}

/** The one thing a line offers for its run: out of the queue, stop, or on again. */
export function RunDo({ run, a, busy }: { run: Pick<Run, "id" | "status" | "task" | "title">; a: Pick<Actions, "cancel" | "stop" | "resume" | "start">; busy: boolean }) {
  const { t } = useT();
  const task = workName(t, run, 60);
  switch (run.status) {
    case "queued": return <Button small busy={busy} onClick={() => void a.cancel(run.id)} testId={`coding-agent-cancel-queued-${run.id}`} aria-label={t("codingAgent.app.cancelNamed", { task })}>{t("codingAgent.cancelQueued")}</Button>;
    case "running": return <Button small icon="stop_circle" busy={busy} onClick={() => void a.stop(run.id)} testId={`coding-agent-stop-${run.id}`} aria-label={t("codingAgent.app.stopNamed", { task })}>{t("codingAgent.stop")}</Button>;
    case "paused": return <Button small icon="play_arrow" busy={busy} onClick={() => void a.resume(run.id)} testId={`coding-agent-resume-${run.id}`} aria-label={t("codingAgent.app.resumeNamed", { task })}>{t("codingAgent.resume")}</Button>;
    case "draft": return <Button small icon="play_arrow" busy={busy} onClick={() => void a.start(run.id)} testId={`coding-agent-start-${run.id}`} aria-label={t("codingAgent.app.startNamed", { task })}>{t("codingAgent.startDraft")}</Button>;
    default: return null;
  }
}
export function TeamDo({ team, stop, busy }: { team: TeamView; stop: (id: string) => void; busy: boolean }) {
  const { t } = useT();
  const active = isTeamActive(team.status);
  if (!active && team.status !== "queued") return null;
  return <Button small icon={active ? "stop_circle" : undefined} busy={busy} onClick={() => stop(team.id)} testId={`coding-team-row-stop-${team.id}`} aria-label={t(active ? "codingAgent.app.stopNamed" : "codingAgent.app.cancelNamed", { task: workName(t, team, 60) })}>{t(active ? "codingAgent.stop" : "codingAgent.cancelQueued")}</Button>;
}

/** A line of the first tab that waits for the owner, with what is asked, or that is being checked. */
export interface Look { waits: boolean; ask?: string | null }
const LookStatus = ({ look, own }: { look?: Look; /** Its own word: how it ended, or that it goes on. */ own: ReactNode }) => {
  const { t } = useT();
  return !look ? own : look.waits ? <><Tag tone="warn">{t("codingAgent.app.waitsForYou")}</Tag>{own}</> : <Status tone="busy">{t("codingAgent.app.beingChecked")}</Status>;
};
const waits = (look?: Look) => (look?.waits ? "" : undefined);

/** A run as a line of a list. */
export function RunLine({ app, run, project, brief, look }: { app: App; run: Run; /** Name the project it worked in. */ project?: boolean; /** Only where and when: who worked on it is on its page. */ brief?: boolean; look?: Look }) {
  const { t, locale } = useT();
  const { c, a, p } = app;
  const pr = prWord(t, run);
  const step = run.status === "running" && run.progress?.length > 0 ? describeStep(t, run.progress[run.progress.length - 1]).label : null;
  const over = run.status !== "draft" && run.status !== "queued" && !isLive(run.status);
  const where = project ? c.projects.find((x) => runBelongsTo(run, x))?.name : null;
  const files = brief ? 0 : run.filesTouched?.length ?? 0;
  const all = [...c.runs, ...app.older.older], source = { kind: "run", run, runs: all } as const;
  const shape = brief ? null : shapeName(t, source), started = !brief && run.status !== "draft" && run.status !== "queued", model = started ? runModelId(run) : null;
  const checks = look && !pr && checksWord(t, run);
  return (
    <Job
      mark={<AgentsMark source={source} />} title={runTitle(t, run, all)} sub={look?.ask ?? (isBoxOwn(run) ? undefined : run.subtitle)}
      testId={`coding-agent-run-row-${run.id}`} openId={`coding-agent-details-${run.id}`} data={{ "data-item": run.id, "data-run-id": run.id, "data-status": run.status, "data-waits": waits(look) }}
      tag={brief && !look && runUnmerged(run) ? <Tag>{t("codingAgent.app.notMerged")}</Tag> : pr && !(look?.waits && pr.tone === "warn") && <Tag tone={pr.tone}>{pr.says}</Tag>}
      status={<LookStatus look={look} own={<RunStatus run={run} testId={`coding-agent-status-${run.id}`} />} />}
      says={
        <span data-testid={`coding-agent-run-meta-${run.id}`}>
          {where && <>{where} · </>}{checks && <>{checks} · </>}
          {shape && <span data-testid={`coding-agent-run-shape-${run.id}`}>{shape} · </span>}
          {step ? t("codingAgent.rowNow", { step })
            : over ? <>{timeAgo(run.completedAt ?? run.startedAt, t)} · {duration(run, locale)}{files > 0 && <> · {t("codingAgent.app.files", { n: files })}</>}</>
              : isLive(run.status) ? t("codingAgent.startedAgo", { when: timeAgo(run.startedAt, t) })
                : t(run.source === "owner" ? "codingAgent.startedByOwner" : "codingAgent.startedByAgent")}
          {started && (model || run.effort) && <> · <ModelName ids={model ? [model] : []} run={run} testId={`coding-agent-run-model-${run.id}`} /></>}
          {run.permissionDenials > 0 && <span className="co-warn"> · {t("codingAgent.app.denied", { n: run.permissionDenials })}</span>}
        </span>
      }
      {...runFar(t, locale, run, c.now)} action={c.runs.some((r) => r.id === run.id) && <RunDo run={run} a={a} busy={c.busy === run.id} />} onOpen={() => p.showRun(run.id)}
    />
  );
}

/** A team as a line of a list. */
export function TeamLine({ app, team, project, brief, look }: { app: App; team: TeamView; project?: boolean; brief?: boolean; look?: Look }) {
  const { t, locale } = useT();
  const { c, a, p } = app;
  const { done, total } = teamCount(team);
  const where = project ? c.projects.find((x) => teamBelongsTo(team, x))?.name : null;
  const runOf = (id: string) => c.runs.find((r) => r.id === id), models = brief ? [] : teamModelIds(team, runOf);
  const wall = team.metrics?.wallMs ?? 0, over = !isTeamActive(team.status) && team.status !== "queued";
  return (
    <Job
      mark={<AgentsMark source={{ kind: "team", team }} runOf={runOf} />} title={workName(t, team)} sub={look?.ask ?? team.subtitle} testId={`coding-team-row-${team.id}`} openId={`coding-team-row-open-${team.id}`} data={{ "data-item": team.id, "data-team-id": team.id, "data-status": team.status, "data-waits": waits(look) }}
      tag={brief && !look && teamUnmerged(team) ? <Tag>{t("codingAgent.app.notMerged")}</Tag> : team.pr && <Tag>{t("codingAgent.viewPr", { n: team.pr.number })}</Tag>}
      status={<LookStatus look={look} own={<TeamStatus team={team} testId={`coding-team-row-status-${team.id}`} />} />}
      says={
        <>
          {where && <>{where} · </>}<span data-testid={`coding-team-row-shape-${team.id}`}>{(!brief && shapeName(t, { kind: "team", team })) || t("codingAgent.app.team")}</span>
          {total > 0 && <span data-testid={`coding-team-row-tasks-${team.id}`}> · {t("codingAgent.app.parts", { done, total })}</span>}
          {over && <> · {timeAgo(team.updatedAt ?? team.createdAt, t)}{wall > 0 && <> · {spell(wall, locale)}</>}</>}
          {models.length > 0 && <> · <ModelName ids={models} testId={`coding-team-row-model-${team.id}`} /></>}
        </>
      }
      far={!over && total > 0 ? (done / total) * 100 : null}
      action={<TeamDo team={team} stop={(id) => void a.stopTeam(id)} busy={c.busy === `team-${team.id}`} />} onOpen={() => p.showTeam(team.id)}
    />
  );
}

/** What did not work, on whichever page is up: our sentence, then the box's own. */
export function TroubleNote({ trouble }: { trouble: Trouble }) {
  const { t } = useT();
  return <Note tone="bad" title={trouble.says} testId="coding-agent-action-error">{trouble.said && trouble.said !== trouble.says ? <span className="k-small">{t("codingAgent.app.boxSaid", { said: trouble.said })}</span> : null}</Note>;
}

/** A project's picture, in a box of its own: the picture bleeds to the edge of whatever holds it. */
export function ProjectMark({ project, big }: { project: Project; big?: boolean }) {
  return (
    <span className="co-mark" data-big={big ? "" : undefined}>
      {project.iconUrl ? <InstalledAppIcon appId={project.folder} iconUrl={project.iconUrl} name={project.name} size={big ? "w-10 h-10" : "w-7 h-7"} /> : <Icon name={project.app ? "deployed_code" : "folder"} />}
    </span>
  );
}
