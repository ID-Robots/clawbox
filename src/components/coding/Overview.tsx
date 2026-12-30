"use client";

import { useState, type ReactNode } from "react";
import { useT } from "@/lib/i18n";
import CodingAgentLiveAgents from "../CodingAgentLiveAgents";
import CodingDecisionInbox from "../CodingDecisionInbox";
import { Button, Fold, Section } from "../kit";
import History from "./History";
import { countOf, projectOfRun, projectOfTeam, type Groups, type Item } from "./groups";
import type { Project, Run } from "./model";
import { RunDo, RunLine, runTitle, TeamDo, TeamLine, workName, type App } from "./parts";

/** How many results a page lists before "Show all". */
const FIRST = 5;

/** A group's name with how many are in it. */
export const Counted = ({ name, n }: { name: string; n: number }) => <>{name}{n > 0 && <> <span className="co-count">{n}</span></>}</>;

/** The questions of these entries, each a card that is answered here. The one component every question of the app is drawn by. */
export function Questions({ app, decisions, inItem, children }: { app: App; decisions: App["c"]["decisions"]; /** On the page of what they are about: no way to it is offered. */ inItem?: boolean; children?: ReactNode }) {
  const { t } = useT();
  const { c, p } = app;
  const all = [...c.runs, ...app.older.older];
  // An open question may be about one older than the lists reach, or of a look at such a one: the inbox says its name.
  const told = (id: string) => c.decisionNames[id] ? c.decisionNames[id].title ?? t("codingAgent.untitled") : null;
  const open = decisions.filter((d) => d.status === "open").length;
  return (
    <CodingDecisionInbox
      quiet title={<Counted name={t("codingAgent.app.waiting")} n={inItem ? 0 : open} />} decisions={decisions} readState={inItem ? "ok" : c.decisionsRead} canAnswer={c.canAnswer} onRefused={c.answerRefused} onRetry={() => { void c.readDecisions(); }} focusId={p.focusDecisionId}
      onAnswered={(entry) => c.setDecisions((prev) => prev.map((d) => (d.id === entry.id ? entry : d)))}
      onOpenRun={inItem ? undefined : p.showRun} onOpenTeam={inItem ? undefined : p.showTeam}
      names={{ run: (id) => { const run = all.find((r) => r.id === id); const of = run && (run.reviewOf ?? run.acceptanceOf ?? run.reviewLoopOf); return run && (!of || !told(id) || all.some((r) => r.id === of)) ? runTitle(t, run, all, 80) : told(id); }, team: (id) => { const team = c.teams.find((x) => x.id === id); return team ? workName(t, team, 80) : told(id); }, about: (id) => (c.decisionNames[id] ?? all.find((r) => r.id === id) ?? c.teams.find((x) => x.id === id))?.subtitle, project: (id) => c.projects.find((x) => x.folder === id)?.name }}
    >{children}</CodingDecisionInbox>
  );
}

/**
 * What stands where in one project: what waits on the owner, what is ready to be
 * looked at, what is worked on and what waits its turn, and the rest folded. Each
 * run and each team is in one of them, and a line opens it.
 */
export default function Overview({ app, project, groups, elsewhere }: { app: App; /** Null: what belongs to no project on the list, whose finished work the page lists itself. */ project: Project | null; groups: Groups; /** The questions that stand on a page open over this one now: each is in one place. */ elsewhere?: ReadonlySet<string> }) {
  const { t } = useT();
  const { c, a, p, older } = app;
  const [all, setAll] = useState(false);
  const work = { runs: [...c.runs, ...older.older], teams: c.teams, projects: c.projects };
  const { waiting, answered, ready, working, done } = groups;
  const line = (item: Item) => (item.kind === "run" ? <RunLine key={item.id} app={app} run={item.run} project={!project} /> : <TeamLine key={item.id} app={app} team={item.team} project={!project} />);
  const n = countOf(groups, c.teams), alone = n.waiting + n.ready + n.working === 0;
  const history = project && <History app={app} find project={project.directory} runs={done.runs} teams={done.teams} />;
  return (
    <div className="co-page" data-testid="coding-overview">
      {/* On the first page none is drawn, nor how their read went: one line there says both. */}
      <Questions app={app} inItem={!project} decisions={[...waiting, ...answered].filter((d) => !elsewhere?.has(d.id))}>
        {ready.length > 0 && (
          <Section title={<Counted name={t("codingAgent.app.ready")} n={n.ready} />} about={t("codingAgent.app.readyAbout")} testId="coding-overview-ready">
            <ul className="co-jobs">{(all ? ready : ready.slice(0, FIRST)).map(line)}</ul>
            {ready.length > FIRST && <div className="co-in"><Button small kind="quiet" onClick={() => setAll((v) => !v)} aria-expanded={all} testId="coding-overview-ready-more">{all ? t("codingAgent.artifactsShowFewer") : t("codingAgent.app.showAll", { n: ready.length })}</Button></div>}
          </Section>
        )}
        <CodingAgentLiveAgents
          title={<Counted name={t("codingAgent.app.working")} n={n.working} />}
          runs={working.runs} teams={working.teams} starts={working.starts} all={work.runs} now={c.now} onOpenRun={p.showRun} onOpenTeam={(team) => p.showTeam(team.id)}
          runTitle={(run) => runTitle(t, run as Run, work.runs)} whereRun={project ? undefined : (run) => projectOfRun(run as Run, work)?.name} whereTeam={project ? undefined : (team) => projectOfTeam(team, c.projects)?.name}
          runDo={(run) => c.runs.some((r) => r.id === run.id) && <RunDo run={run} a={a} busy={c.busy === run.id} />} teamDo={(team) => <TeamDo team={team} stop={(id) => void a.stopTeam(id)} busy={c.busy === `team-${team.id}`} />}
        />
        {/* With nothing else here and nothing finished, its own words say so, with the way to what is older still. */}
        {history && (alone && n.done === 0 ? history : (
          <Fold key={project.directory} bare open={alone} icon="task_alt" title={n.done > 0 ? `${t("codingAgent.app.done")} ${n.done}` : t("codingAgent.app.done")} testId="coding-overview-done" buttonTestId="coding-overview-done-open">{history}</Fold>
        ))}
      </Questions>
    </div>
  );
}
