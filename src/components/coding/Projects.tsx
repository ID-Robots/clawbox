"use client";

import { useState } from "react";
import { isLive } from "@/lib/coding-agent-status";
import { useT } from "@/lib/i18n";
import { timeAgo } from "../clawkeep-ui";
import { isTeamActive } from "../CodingTeamPage";
import { Button, Note, PageHeader, Section, State, Status, Tag } from "../kit";
import { SearchBox } from "../kit/app";
import { runBelongsTo, teamBelongsTo } from "./model";
import { Job, ProjectMark, type App } from "./parts";

/** How many projects the page lists before "Show all". */
const FIRST = 6;

/** Projects: each is a line; its page has what happened in it, its files, and what may be done with it. */
export default function Projects({ app, removed, onSeen }: { app: App; /** Where the last removed project went: kept here, because that path is the undo. */ removed: { folder: string; trashPath: string } | null; onSeen: () => void }) {
  const { t } = useT();
  const { c, p, ask, standalone } = app;
  const [all, setAll] = useState(false);
  const [find, setFind] = useState("");
  const atWork = (project: (typeof c.projects)[number]) =>
    project.latestRun?.status === "running" || c.runs.some((r) => isLive(r.status) && runBelongsTo(r, project)) || c.teams.some((x) => isTeamActive(x.status) && teamBelongsTo(x, project));
  // One with something at work first, then the box's own order (newest change, then name): the sort is stable.
  const ordered = [...c.projects].sort((a, b) => Number(atWork(b)) - Number(atWork(a)));
  const word = find.trim().toLocaleLowerCase();
  const found = word ? ordered.filter((x) => `${x.name} ${x.folder}`.toLocaleLowerCase().includes(word)) : ordered;
  const create = (kind: "main" | "key") => ask && <Button kind={kind} icon="add" onClick={() => ask()} testId="coding-agent-new">{t("codingAgent.createNewProject")}</Button>;
  return (
    <>
      <PageHeader title={t("codingAgent.app.projects")} about={t("codingAgent.app.projectsAbout")} action={c.projects.length > 0 && create("main")} />
      {standalone && <Note live={false} testId="coding-agent-new-needs-desktop">{t("codingAgent.newNeedsDesktop")}</Note>}
      {removed && (
        <Note tone="good" title={t("codingAgent.delete.movedTo", { folder: removed.folder })} testId="coding-agent-project-removed" action={<Button small kind="quiet" onClick={onSeen} testId="coding-agent-project-removed-dismiss">{t("codingAgent.delete.close")}</Button>}>
          <span className="k-mono">{removed.trashPath}</span>
        </Note>
      )}
      {c.projects.length === 0 ? (
        <State icon="folder_open" title={t(c.projectsDir ? "codingAgent.app.noProjects" : "codingAgent.app.noFolder")} testId="coding-agent-projects-empty-panel" action={c.projectsDir ? create("main") : <Button kind="main" onClick={() => p.showSettings(null, "folder")}>{t("codingAgent.app.chooseFolder")}</Button>}>
          <span data-testid="coding-agent-projects-empty">{c.projectsDir ? t("codingAgent.noProjects", { folder: c.projectsDir }) : t("codingAgent.projectFolderUnset")}</span>
        </State>
      ) : (
        <>
          {(c.projects.length > 2 * FIRST || find !== "") && <SearchBox value={find} onChange={setFind} label={t("codingAgent.app.findProject")} clear={t("codingAgent.app.clearFind")} testId="coding-agent-find-project" />}
          {found.length === 0 ? <State icon="search_off" title={t("codingAgent.app.noneFound", { word: find.trim() })} action={<Button onClick={() => setFind("")}>{t("codingAgent.app.clearFind")}</Button>} /> : (
            <Section testId="coding-agent-projects-section">
              <ul className="co-jobs" data-testid="coding-agent-projects">
                {(all || word ? found : found.slice(0, FIRST)).map((project) => (
                  <Job
                    // The absolute folder: a code project and a folder of the owner's can share a name.
                    key={project.directory} mark={<ProjectMark project={project} />} title={project.name} testId={`coding-agent-project-${project.folder}`} openId={`coding-agent-project-open-${project.folder}`} onOpen={() => p.showProject(project.directory)}
                    status={atWork(project) ? <Status tone="busy">{t("codingAgent.app.atWork")}</Status> : project.onDesktop ? <Tag>{t("codingAgent.onDesktop")}</Tag> : project.kind === "codeProject" ? <Tag>{t("codingAgent.codeProject")}</Tag> : null}
                    says={project.lastCommit ? t("codingAgent.app.changed", { when: timeAgo(project.lastCommit.date, t) }) : t("codingAgent.noCommits")}
                  />
                ))}
              </ul>
            </Section>
          )}
          {!word && c.projects.length > FIRST && <div className="co-after"><Button onClick={() => setAll((v) => !v)} aria-expanded={all} testId="coding-agent-projects-more">{all ? t("codingAgent.showFewerProjects") : t("codingAgent.showAllProjects", { count: c.projects.length })}</Button></div>}
        </>
      )}
    </>
  );
}
