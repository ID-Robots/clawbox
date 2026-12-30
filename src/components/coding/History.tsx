"use client";

import { useState, type Dispatch, type SetStateAction } from "react";
import { isLive } from "@/lib/coding-agent-status";
import { useT } from "@/lib/i18n";
import { Button, Check, Note, Section, State } from "../kit";
import { SearchBox } from "../kit/app";
import { isTeamActive, type TeamView } from "../CodingTeamPage";
import { LIST_PAGE, runBelongsTo, teamBelongsTo, type Run } from "./model";
import { isBoxOwn, RunLine, runTitle, TeamLine, type App } from "./parts";

/**
 * Runs and teams as one list: at work first, then the newest. What the box
 * started by itself about another run, and the members of a team, are kept out
 * until asked for: each is told on its own run's or team's page. Past the last
 * of them, the older runs "Keep everything" kept, a page at a time.
 */
export default function History({ app, runs, teams, project, find, place }: { app: App; runs: readonly Run[]; teams: readonly TeamView[]; /** One folder's list; null is every project's. */ project: string | null; /** With a search over it. */ find?: boolean; /** On the first tab: how many are shown, kept by the app so that Back finds the list as it was, and each line brief. */ place?: [number, Dispatch<SetStateAction<number>>] }) {
  const { t } = useT();
  const { c, older } = app;
  const [word, setWord] = useState("");
  const [own, setOwn] = useState(false);
  // What was asked for already stays asked for: the first page of an empty project moves its list into the Done fold.
  const kept = useState(() => LIST_PAGE + (older.paged[project ?? ""]?.loaded ?? 0)), [shown, setShown] = place ?? kept;
  const all = [...c.runs, ...older.older.filter((o) => !c.runs.some((r) => r.id === o.id))];
  const inTeam = new Set(c.teams.flatMap((team) => (team.runs ?? []).map((r) => r.id)));
  const side = (r: Run) => (isBoxOwn(r) || Boolean(r.team) || inTeam.has(r.id)) && !isLive(r.status);
  const sides = runs.filter(side).length;
  // Nothing else to show: then these are what there is.
  const every = own || (sides === runs.length && teams.length === 0);
  const rows = [
    ...runs.filter((r) => every || !side(r)).map((run) => ({
      id: run.id, live: isLive(run.status), at: run.completedAt ?? run.startedAt, line: <RunLine key={run.id} app={app} run={run} project={project === null} brief={!!place} />,
      words: `${runTitle(t, run, all, 400)} ${run.subtitle ?? ""} ${run.task} ${c.projects.find((x) => runBelongsTo(run, x))?.name ?? ""} ${run.id}`,
    })),
    ...teams.map((team) => ({
      id: team.id, live: isTeamActive(team.status), at: team.updatedAt ?? team.createdAt, line: <TeamLine key={team.id} app={app} team={team} project={project === null} brief={!!place} />,
      words: `${team.title ?? ""} ${team.subtitle ?? ""} ${team.goal} ${c.projects.find((x) => teamBelongsTo(team, x))?.name ?? ""} ${team.id}`,
    })),
  ].sort((a, b) => Number(b.live) - Number(a.live) || b.at - a.at);
  const wanted = word.trim().toLocaleLowerCase();
  const found = wanted ? rows.filter((r) => r.words.toLocaleLowerCase().includes(wanted)) : rows;
  const page = older.paged[project ?? ""];
  const allRead = page !== undefined && page.loaded >= page.total;
  return (
    <>
      {find && (rows.length > 6 || word !== "") && <SearchBox value={word} onChange={(v) => { setWord(v); setShown(LIST_PAGE); }} label={t("codingAgent.app.findFinished")} clear={t("codingAgent.app.clearFind")} testId="coding-agent-find" />}
      {found.length > 0 ? <Section testId="coding-agent-runs"><ul className="co-jobs">{found.slice(0, shown).map((r) => r.line)}</ul></Section>
        : wanted ? <State icon="search_off" title={t("codingAgent.app.noneFound", { word: word.trim() })} testId="coding-agent-find-none" action={<Button onClick={() => setWord("")}>{t("codingAgent.app.clearFind")}</Button>} />
          : <State icon="history" title={t(project === null ? "codingAgent.app.noneFinished" : "codingAgent.app.noneHere")} testId="coding-agent-runs-empty">{t(project === null ? "codingAgent.app.noneFinishedAbout" : "codingAgent.app.noneHereAbout")}</State>}
      <div className="co-after">
        {found.length > shown && <Button onClick={() => setShown((n) => n + LIST_PAGE)} testId="coding-agent-runs-more">{t("codingAgent.more")} ({found.length - shown})</Button>}
        {/* Asked for, not read on open: the history is a file per run, and most visits never want it. */}
        {found.length <= shown && !allRead && (
          <Button kind="quiet" icon="history" busy={older.busy} testId="coding-agent-show-older" onClick={() => { void older.showOlder(project).then((n) => setShown((s) => s + n)); }}>
            {t("codingAgent.history.showOlder")}{page && ` (${page.total - page.loaded})`}
          </Button>
        )}
        {sides > 0 && sides < runs.length + teams.length && <Check on={own} onChange={setOwn} label={t("codingAgent.app.showOwn", { n: sides })} testId="coding-agent-show-own" />}
      </div>
      {allRead && page.total === 0 && <Note live testId="coding-agent-older-empty">{t("codingAgent.history.olderEmpty", { count: c.status?.historyLiveKept ?? 30 })}</Note>}
    </>
  );
}
