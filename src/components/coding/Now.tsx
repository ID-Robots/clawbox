"use client";

import { useEffect, type Dispatch, type ReactNode, type SetStateAction } from "react";
import type { DecisionEntry } from "@/lib/coding-decision-state";
import { useT } from "@/lib/i18n";
import CodingAgentLiveAgents from "../CodingAgentLiveAgents";
import { decisionAskText } from "../CodingDecisionInbox";
import { Fold, Section, Tag } from "../kit";
import { groupNow, projectOfDecision, projectOfRun, projectOfStart, projectOfTeam, type Item, type Now as Four, type Waiting, type Work } from "./groups";
import History from "./History";
import { IDLE_POLL_MS, type Run } from "./model";
import { Counted } from "./Overview";
import { Job, type Look, RunDo, RunLine, runTitle, TeamDo, TeamLine, workName, type App } from "./parts";
import { QuestionsUnread } from "./Projects";
import Standing from "./Standing";

/** How many finished ones stand there before "Show more". */
export const LAST_FEW = 5;

/** A group with nothing in it: its name and its nought, in one line. */
function Thin({ id, name, children }: { id: string; name: string; children?: string }) {
  return <div className="co-thin" data-testid={`coding-now-${id}`} data-n={0}><h3>{name} <span className="co-count">0</span></h3>{children && <p>{children}</p>}</div>;
}

/**
 * The first tab: what goes on in all projects. What waits for the owner is there
 * only while something does, and what is finished is one closed line. A run or a
 * team is one line in one group (`groupNow`), and the line opens it; what checks
 * a run is told on that run's line.
 */
export default function Now({ app, work, few, finished }: { app: App; work: Work; /** How many of the finished are shown: kept by the app, so that Back finds the list as it was. */ few: [number, Dispatch<SetStateAction<number>>]; /** Whether Done stands open: kept there too, for the same reason. */ finished: [boolean, Dispatch<SetStateAction<boolean>>] }) {
  const { t } = useT();
  const { c, a, p } = app;
  // The app reads by the clock only while something is at work, and hears of a start through the desktop alone: idle, this page looks by itself. A hidden one waits for its visible edge.
  const { anyRunning, load } = c;
  useEffect(() => {
    if (anyRunning) return;
    const id = setInterval(() => { if (document.visibilityState !== "hidden") void load({ tick: true }); }, IDLE_POLL_MS);
    return () => clearInterval(id);
  }, [anyRunning, load]);
  const { waiting, running, queued, done } = groupNow(work);
  const count = (of: Four["queued"]) => of.runs.length + of.teams.length + of.starts.length;
  const n = { waiting: waiting.length, running: count(running) + running.checked.length, queued: count(queued), done: count(done) };
  const names = { waiting: t("codingAgent.app.waitingForYou"), running: t("codingAgent.statusRunning"), queued: t("codingAgent.statusQueued"), done: t("codingAgent.app.done") };

  const lines = (title: string, part: Four["queued"], of?: number, more?: ReactNode) => (
    <CodingAgentLiveAgents
      detail title={title && <Counted name={title} n={of ?? 0} />} runs={part.runs} teams={part.teams} starts={part.starts} all={work.runs} now={c.now} onOpenRun={p.showRun} onOpenTeam={(team) => p.showTeam(team.id)}
      runTitle={(run) => runTitle(t, run as Run, work.runs)} whereRun={(run) => projectOfRun(run as Run, work)?.name} whereTeam={(team) => projectOfTeam(team, c.projects)?.name} whereStart={(start) => projectOfStart(start, c.projects)?.name}
      runDo={(run) => <RunDo run={run} a={a} busy={c.busy === run.id} />} teamDo={(team) => <TeamDo team={team} stop={(id) => void a.stopTeam(id)} busy={c.busy === `team-${team.id}`} />}
    >{more}</CodingAgentLiveAgents>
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
  const looked = (item: Item, look: Look) => item.kind === "run" ? <RunLine key={item.id} app={app} run={item.run} project brief look={look} /> : <TeamLine key={item.id} app={app} team={item.team} project brief look={look} />;
  const waits = ({ item, asks }: Waiting) => {
    const [d] = asks, ask = d && asked(d);
    if (item) return looked(item, { waits: true, ask });
    // Its run or its team is older than the lists, or what its checker looks at was cleared: the question is all there is of it here.
    const about = d.teamId ?? d.runId, name = work.runs.some((r) => r.id === about) ? null : called(about);
    return (
      <Job
        key={d.id} icon="inbox" title={name || ask} sub={name ? ask : undefined} says={projectOfDecision(d, work)?.name} status={<Tag tone="warn">{t("codingAgent.app.waitsForYou")}</Tag>} testId={`coding-now-ask-${d.id}`}
        data={{ "data-item": about ?? d.id, "data-waits": "" }} onOpen={() => (d.teamId ? p.showTeam(d.teamId) : d.runId ? p.showRun(d.runId) : p.go("solved"))}
      />
    );
  };

  return (
    <div className="co-page" data-testid="coding-now">
      <Standing app={app} />
      <QuestionsUnread app={app} />
      {/* Nothing going on at all is said once, not three times. */}
      {n.waiting + n.running + n.queued === 0 ? <p className="co-idle" data-testid="coding-now-idle">{t("codingAgent.app.nowIdle")}</p> : (
        <>
          {n.waiting > 0 && <div data-testid="coding-now-waiting" data-n={n.waiting}><Section title={<Counted name={names.waiting} n={n.waiting} />}><ul className="co-jobs">{waiting.map(waits)}</ul></Section></div>}
          {n.running > 0 ? <div data-testid="coding-now-running" data-n={n.running}>{lines(names.running, running, n.running, running.checked.length > 0 && running.checked.map((item) => looked(item, { waits: false })))}</div> : <Thin id="running" name={names.running}>{t("codingAgent.app.nowIdle")}</Thin>}
          {n.queued > 0 ? <div data-testid="coding-now-queued" data-n={n.queued}>{lines(names.queued, queued, n.queued)}</div> : <Thin id="queued" name={names.queued} />}
        </>
      )}
      {n.done > 0 ? (
        <div data-testid="coding-now-done" data-n={n.done}>
          <Fold bare open={finished[0]} onToggle={finished[1]} icon="task_alt" title={`${names.done} ${n.done}`} buttonTestId="coding-now-done-open">
            <div className="co-page co-done">{lines("", { runs: [], teams: [], starts: done.starts })}{done.runs.length + done.teams.length > 0 && <History app={app} project={null} runs={done.runs} teams={done.teams} place={few} />}</div>
          </Fold>
        </div>
      ) : <Thin id="done" name={names.done}>{t("codingAgent.app.noneFinished")}</Thin>}
    </div>
  );
}
