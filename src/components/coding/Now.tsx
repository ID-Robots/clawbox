"use client";

import { useEffect, type Dispatch, type SetStateAction } from "react";
import type { DecisionEntry } from "@/lib/coding-decision-state";
import { useT } from "@/lib/i18n";
import CodingAgentLiveAgents from "../CodingAgentLiveAgents";
import { decisionAskText } from "../CodingDecisionInbox";
import { Section, Tag } from "../kit";
import { groupNow, projectOfDecision, projectOfRun, projectOfStart, projectOfTeam, type Now as Four, type Reviewed, type Work } from "./groups";
import History from "./History";
import { IDLE_POLL_MS, type Run } from "./model";
import { Counted } from "./Overview";
import { Job, RunDo, RunLine, runTitle, TeamDo, TeamLine, workName, type App } from "./parts";
import { QuestionsUnread } from "./Projects";
import Standing from "./Standing";

/** How many finished ones stand there before "Show more". */
export const LAST_FEW = 5;

/** A group with nothing in it: its name and its nought, in one line. */
function Thin({ id, name, children }: { id: string; name: string; children?: string }) {
  return <div className="co-thin" data-testid={`coding-now-${id}`} data-n={0}><h3>{name} <span className="co-count">0</span></h3>{children && <p>{children}</p>}</div>;
}

/**
 * The first tab: what goes on in all projects, in four groups under each other.
 * A run or a team is one line in one of them (`groupNow`), and the line opens it;
 * what checks a run is told on that run's line.
 */
export default function Now({ app, work, few }: { app: App; work: Work; /** How many of the finished are shown: kept by the app, so that Back finds the list as it was. */ few: [number, Dispatch<SetStateAction<number>>] }) {
  const { t } = useT();
  const { c, a, p } = app;
  // The app reads by the clock only while something is at work, and hears of a start through the desktop alone: idle, this page looks by itself. A hidden one waits for its visible edge.
  const { anyRunning, load } = c;
  useEffect(() => {
    if (anyRunning) return;
    const id = setInterval(() => { if (document.visibilityState !== "hidden") void load({ tick: true }); }, IDLE_POLL_MS);
    return () => clearInterval(id);
  }, [anyRunning, load]);
  const { running, queued, review, done } = groupNow(work, c.now);
  const count = (of: Four["running"]) => of.runs.length + of.teams.length + of.starts.length;
  const n = { running: count(running), queued: count(queued), review: review.length, done: count(done) };
  const names = { running: t("codingAgent.statusRunning"), queued: t("codingAgent.statusQueued"), review: t("codingAgent.app.review"), done: t("codingAgent.app.done") };

  const lines = (title: string, part: Four["running"], of?: number) => (
    <CodingAgentLiveAgents
      detail title={title && <Counted name={title} n={of ?? 0} />} runs={part.runs} teams={part.teams} starts={part.starts} all={work.runs} now={c.now} onOpenRun={p.showRun} onOpenTeam={(team) => p.showTeam(team.id)}
      runTitle={(run) => runTitle(t, run as Run, work.runs)} whereRun={(run) => projectOfRun(run as Run, work)?.name} whereTeam={(team) => projectOfTeam(team, c.projects)?.name} whereStart={(start) => projectOfStart(start, c.projects)?.name}
      runDo={(run) => <RunDo run={run} a={a} busy={c.busy === run.id} />} teamDo={(team) => <TeamDo team={team} stop={(id) => void a.stopTeam(id)} busy={c.busy === `team-${team.id}`} />}
    />
  );

  const called = (id: string | null) => {
    const run = work.runs.find((r) => r.id === id), team = c.teams.find((x) => x.id === id);
    return run ? runTitle(t, run, work.runs, 80) : team ? workName(t, team, 80) : id && c.decisionNames[id]?.title;
  };
  /** What is asked, in one sentence that calls its task by name. */
  const asked = (d: DecisionEntry) => {
    const run = called(d.runId), team = called(d.teamId);
    return d.askedBy === "agent" ? d.ask : decisionAskText(t, { ...d, params: { ...d.params, ...(run ? { run: t("codingAgent.app.quoted", { name: run }) } : {}), ...(team ? { team: t("codingAgent.app.quoted", { name: team }) } : {}) } }, d.ask);
  };
  const looked = ({ item, waits, asks }: Reviewed) => {
    const [d] = asks, look = { waits, ask: d && asked(d) };
    if (item) return item.kind === "run" ? <RunLine key={item.id} app={app} run={item.run} project brief look={look} /> : <TeamLine key={item.id} app={app} team={item.team} project brief look={look} />;
    // Its run or its team is older than the lists, or what its checker looks at was cleared: the question is all there is of it here.
    const about = d.teamId ?? d.runId, name = work.runs.some((r) => r.id === about) ? null : called(about);
    return (
      <Job
        key={d.id} icon="inbox" title={name || look.ask!} sub={name ? look.ask : undefined} says={projectOfDecision(d, work)?.name} status={<Tag tone="warn">{t("codingAgent.app.waitsForYou")}</Tag>} testId={`coding-now-ask-${d.id}`}
        data={{ "data-item": (name && about) || d.id, "data-waits": "" }} onOpen={() => (d.teamId ? p.showTeam(d.teamId) : d.runId ? p.showRun(d.runId) : p.go("solved"))}
      />
    );
  };

  return (
    <div className="co-page" data-testid="coding-now">
      <Standing app={app} />
      <QuestionsUnread app={app} />
      {/* Nothing going on at all is said once, not three times. */}
      {n.running + n.queued + n.review === 0 ? <p className="co-idle" data-testid="coding-now-idle">{t("codingAgent.app.nowIdle")}</p> : (
        <>
          {n.running > 0 ? <div data-testid="coding-now-running" data-n={n.running}>{lines(names.running, running, n.running)}</div> : <Thin id="running" name={names.running}>{t("codingAgent.app.nowIdle")}</Thin>}
          {n.queued > 0 ? <div data-testid="coding-now-queued" data-n={n.queued}>{lines(names.queued, queued, n.queued)}</div> : <Thin id="queued" name={names.queued} />}
          {n.review > 0 ? <div data-testid="coding-now-review" data-n={n.review}><Section title={<Counted name={names.review} n={n.review} />}><ul className="co-jobs">{review.map(looked)}</ul></Section></div> : <Thin id="review" name={names.review} />}
        </>
      )}
      {n.done > 0 ? (
        <div data-testid="coding-now-done" data-n={n.done}>
          <Section bare title={<Counted name={names.done} n={n.done} />}>
            <div className="co-page co-done">{lines("", { runs: [], teams: [], starts: done.starts })}{done.runs.length + done.teams.length > 0 && <History app={app} project={null} runs={done.runs} teams={done.teams} place={few} />}</div>
          </Section>
        </div>
      ) : <Thin id="done" name={names.done}>{t("codingAgent.app.noneFinished")}</Thin>}
    </div>
  );
}
