"use client";

import { useState } from "react";
import { isLive, isSettled } from "@/lib/coding-agent-status";
import { useT } from "@/lib/i18n";
import { timeAgo } from "../clawkeep-ui";
import { isTeamActive } from "../CodingTeamPage";
import { Button, Buttons, Fold, Note, PageHeader, Row, Section, State, Status, Tag } from "../kit";
import { SearchBox } from "../kit/app";
import { countOf, groupWork, workOf, type Work } from "./groups";
import History from "./History";
import Overview from "./Overview";
import { Job, ProjectMark, type App } from "./parts";
import Standing from "./Standing";
import type { FirstTab } from "./use-places";

/** What the first page's tabs are called. */
export const FIRST_TABS: Record<FirstTab, string> = { now: "codingAgent.app.now", projects: "codingAgent.app.projects", prs: "codingAgent.app.prs" };

/** How many projects the page lists before "Show all". */
const FIRST = 6;

const Create = ({ app }: { app: App }) => { const { t } = useT(); return app.ask ? <Button kind="main" icon="add" onClick={() => app.ask?.()} testId="coding-agent-new">{t("codingAgent.createNewProject")}</Button> : null; };

/** The name of the first page's open tab, the way to what the assistant solved, and its gear. Also over a page that is not read yet, or cannot be: the settings are always in reach. */
export function Head({ app }: { app: App }) {
  const { t } = useT();
  const gear = t("codingAgent.openSettings"), solved = t("codingAgent.app.solved"), now = app.p.first === "now";
  return (
    <PageHeader
      title={t(FIRST_TABS[app.p.first])} about={!now && app.c.status && t(app.p.first === "prs" ? "codingAgent.app.prsAbout" : "codingAgent.app.projectsAbout")}
      action={<Buttons>{(now ? app.c.projectsDir : app.c.projects.length > 0) && <Create app={app} />}<Button only kind="quiet" icon="fact_check" onClick={() => app.p.go("solved")} aria-label={solved} title={solved} testId="coding-agent-solved-open" /><Button only kind="quiet" icon="settings" onClick={() => app.p.showSettings(null)} aria-label={gear} title={gear} testId="coding-agent-settings-open" /></Buttons>}
    />
  );
}

/** The questions could not be read: nobody can say that none waits. */
export function QuestionsUnread({ app: { c } }: { app: App }) {
  const { t } = useT();
  return c.decisionsRead === "failed" && <Note tone="bad" title={t("codingAgent.decisions.readFailed")} testId="coding-decision-read-failed" action={<Button small onClick={() => { void c.readDecisions(); }} testId="coding-decision-retry">{t("codingAgent.decisions.retry")}</Button>} />;
}

/** The first page's second tab: the projects, each a line that says what waits in it and opens its conversation; under them what belongs to none, and everything that is finished. */
export default function Projects({ app, work, removed, onSeen, finished, onFinished }: { app: App; work: Work; /** Where the last removed project went: kept here, because that path is the undo. */ removed: { folder: string; trashPath: string } | null; onSeen: () => void; /** The fold at the end, open or shut. */ finished: boolean; onFinished: (open: boolean) => void }) {
  const { t } = useT();
  const { c, p, standalone } = app;
  const [all, setAll] = useState(false);
  const [find, setFind] = useState("");
  const rows = c.projects.map((project) => {
    const here = workOf(work, project), n = countOf(groupWork(here, work, c.now), work.teams);
    const live = project.latestRun?.status === "running" || here.runs.some((r) => isLive(r.status)) || here.teams.some((x) => isTeamActive(x.status));
    return { project, n, live };
    // What waits for you first, then what is at work, then the box's own order (newest change, then name): the sort is stable.
  }).sort((a, b) => Number(b.n.waiting > 0) - Number(a.n.waiting > 0) || Number(b.live) - Number(a.live));
  const word = find.trim().toLocaleLowerCase();
  const found = word ? rows.filter(({ project: x }) => `${x.name} ${x.folder}`.toLocaleLowerCase().includes(word)) : rows;
  // No question is drawn here, so what one is about keeps its line.
  const loose = groupWork({ ...workOf(work, null), decisions: [] }, work, c.now), k = countOf(loose, work.teams), any = work.runs.length + work.teams.length > 0;
  const waits = c.decisions.filter((d) => d.status === "open").length;
  return (
    <>
      <Standing app={app} />
      {standalone && <Note live={false} testId="coding-agent-new-needs-desktop">{t("codingAgent.newNeedsDesktop")}</Note>}
      {removed && (
        <Note tone="good" title={t("codingAgent.delete.movedTo", { folder: removed.folder })} testId="coding-agent-project-removed" action={<Button small kind="quiet" onClick={onSeen} testId="coding-agent-project-removed-dismiss">{t("codingAgent.delete.close")}</Button>}>
          <span className="k-mono">{removed.trashPath}</span>
        </Note>
      )}
      <QuestionsUnread app={app} />
      {waits > 0 && <Section><Row icon="inbox" label={t("codingAgent.app.waits", { n: waits })} onPress={() => p.go("solved")} testId="coding-waits" /></Section>}
      {c.projects.length === 0 ? (
        <State icon="folder_open" title={t(c.projectsDir ? "codingAgent.app.noProjects" : "codingAgent.app.noFolder")} testId="coding-agent-projects-empty-panel" action={c.projectsDir ? <Create app={app} /> : <Button kind="main" onClick={() => p.showSettings(null, "folder")}>{t("codingAgent.app.chooseFolder")}</Button>}>
          <span data-testid="coding-agent-projects-empty">{c.projectsDir ? t("codingAgent.noProjects", { folder: c.projectsDir }) : t("codingAgent.projectFolderUnset")}</span>
        </State>
      ) : (
        <>
          {(c.projects.length > 2 * FIRST || find !== "") && <SearchBox value={find} onChange={setFind} label={t("codingAgent.app.findProject")} clear={t("codingAgent.app.clearFind")} testId="coding-agent-find-project" />}
          {found.length === 0 ? <State icon="search_off" title={t("codingAgent.app.noneFound", { word: find.trim() })} action={<Button onClick={() => setFind("")}>{t("codingAgent.app.clearFind")}</Button>} /> : (
            <Section testId="coding-agent-projects-section">
              <ul className="co-jobs" data-testid="coding-agent-projects">
                {(all || word ? found : found.slice(0, FIRST)).map(({ project, n, live }) => (
                  <Job
                    // The absolute folder: a code project and a folder of the owner's can share a name.
                    key={project.directory} mark={<ProjectMark project={project} />} title={project.name} testId={`coding-agent-project-${project.folder}`} openId={`coding-agent-project-open-${project.folder}`} onOpen={() => p.showProject(project.directory)}
                    status={n.waiting > 0 ? <Tag tone="warn">{t("codingAgent.app.waits", { n: n.waiting })}</Tag> : live ? <Status tone="busy">{t("codingAgent.app.atWork")}</Status> : n.ready > 0 ? <Tag tone="good">{t("codingAgent.app.readyCount", { n: n.ready })}</Tag> : project.onDesktop ? <Tag>{t("codingAgent.onDesktop")}</Tag> : project.kind === "codeProject" ? <Tag>{t("codingAgent.codeProject")}</Tag> : null}
                    says={project.lastCommit ? t("codingAgent.app.changed", { when: timeAgo(project.lastCommit.date, t) }) : t("codingAgent.noCommits")}
                  />
                ))}
              </ul>
            </Section>
          )}
          {!word && c.projects.length > FIRST && <div className="co-after"><Button onClick={() => setAll((v) => !v)} aria-expanded={all} testId="coding-agent-projects-more">{all ? t("codingAgent.showFewerProjects") : t("codingAgent.showAllProjects", { count: c.projects.length })}</Button></div>}
        </>
      )}
      {/* Work in a folder that is on the list no more, or never was. */}
      {k.ready + k.working > 0 && (
        <section className="co-page co-loose" aria-label={t("codingAgent.app.noProject")} data-testid="coding-loose">
          <h3 className="co-sub">{t("codingAgent.app.noProject")}</h3>
          <Overview app={app} project={null} groups={loose} />
        </section>
      )}
      {(any || c.projects.length > 0) && <Fold bare open={finished} onToggle={onFinished} icon="task_alt" title={t("codingAgent.app.allFinished")} about={t("codingAgent.app.allFinishedAbout")} testId="coding-agent-finished" buttonTestId="coding-agent-finished-open">
        <div className="co-page"><History app={app} find={any} project={null} runs={work.runs.filter((r) => isSettled(r.status))} teams={work.teams.filter((x) => !isTeamActive(x.status) && x.status !== "queued")} /></div>
      </Fold>}
    </>
  );
}
