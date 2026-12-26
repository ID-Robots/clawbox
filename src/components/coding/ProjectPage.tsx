"use client";

import { useState } from "react";
import { buildRunNotesPrompt } from "@/lib/coding-project-prompts";
import { isLive } from "@/lib/coding-agent-status";
import { githubRepoName, githubWebUrl } from "@/lib/github-url";
import { useT } from "@/lib/i18n";
import { dispatchChatMessage } from "@/lib/ui-events";
import { renderText } from "@/lib/chat-markdown";
import { timeAgo } from "../clawkeep-ui";
import CodingProjectFinishStepsCard from "../CodingProjectFinishStepsCard";
import CodingProjectProofPackCard from "../CodingProjectProofPackCard";
import CodingProjectFoldersCard from "../CodingProjectFoldersCard";
import CodingProjectMcpServersCard from "../CodingProjectMcpServersCard";
import CodingProjectWorkspace from "../CodingProjectWorkspace";
import { isTeamActive } from "../CodingTeamPage";
import { Button, ButtonLink, Buttons, DangerZone, Fold, Pad, Row, Section, Status, Tag } from "../kit";
import History from "./History";
import { runBelongsTo, teamBelongsTo, type Project } from "./model";
import { ProjectMark, TeamStatus, type App } from "./parts";
import { targetOf } from "./use-actions";
import { projectQuery, useProjectGit, useRunNotes } from "./use-project";

/** One project: open it, ask for more, see what happened in it. No inputs: a run or a team is asked for in the chat. */
export default function ProjectPage({ app, project, onDelete }: { app: App; project: Project; onDelete: () => void }) {
  const { t } = useT();
  const { c, a, p, older, ask, standalone } = app;
  const git = useProjectGit(project, a.gitVersion);
  const notes = useRunNotes(project);
  const [tools, setTools] = useState(false);
  const runs = [...c.runs, ...older.older.filter((o) => !c.runs.some((r) => r.id === o.id))].filter((r) => runBelongsTo(r, project));
  const teams = c.teams.filter((x) => teamBelongsTo(x, project));
  const live = runs.some((r) => isLive(r.status)), team = teams.find((x) => isTeamActive(x.status)) ?? null;
  // The pull request for the branch the project is on: one opened from this page, or one a run opened for that same branch.
  const runPr = git?.branch ? c.runs.find((r) => runBelongsTo(r, project) && r.pr?.url && r.pr.number && r.pr.branch === git.branch)?.pr : undefined;
  const pr = a.projectPrs[project.directory] ?? (runPr?.url && runPr.number ? { number: runPr.number, url: runPr.url } : null);
  const last = git?.lastCommit ?? project.lastCommit ?? null;
  const web = githubWebUrl(git?.remote), key = `project-${project.folder}`, query = projectQuery(project);
  const opens = project.onDesktop || Boolean(project.app?.port);
  return (
    <div className="co-page" data-testid="coding-agent-project-page">
      <header className="co-head">
        <ProjectMark project={project} big />
        <div>
          <h2 className="k-title">{project.name}</h2>
          <p className="co-tags" data-testid="coding-agent-project-pills">
            <span data-testid="coding-agent-project-pill">
              {team ? <TeamStatus team={team} /> : live ? <Status tone="busy">{t("codingAgent.app.atWork")}</Status> : project.onDesktop ? <Tag>{t("codingAgent.onDesktop")}</Tag> : project.kind === "codeProject" ? <Tag>{t("codingAgent.codeProject")}</Tag> : null}
            </span>
            {/* A clawbox.json makes the folder a ClawBox APP, not just a folder with history. */}
            {project.app && <span title={project.app.description ?? undefined} data-testid={`coding-agent-app-chip-${project.folder}`}><Tag>{t("codingAgent.clawboxApp")}</Tag></span>}
          </p>
        </div>
        <Buttons>
          {opens && <Button kind="main" icon="open_in_new" onClick={() => void a.openOrAdd(project)} testId="coding-agent-project-open">{t(project.onDesktop ? "codingAgent.open" : "launcher.addToDesktop")}</Button>}
        </Buttons>
      </header>
      {/* The next run, or a team, is asked for in the chat's Create card with this project chosen: the card composes, the assistant carries it. */}
      {ask && (
        <div className="co-start" data-testid="coding-agent-project-start">
          <Button kind={opens ? "key" : "main"} icon="add" onClick={() => ask({ project: project.directory })} testId="coding-agent-project-start-run">{t("codingAgent.projectStartRun")}</Button>
          <Button kind="quiet" icon="groups" onClick={() => ask({ project: project.directory, team: true })} testId="coding-agent-project-start-team">{t("codingAgent.projectStartTeam")}</Button>
        </div>
      )}
      <CodingProjectWorkspace
        key={`workspace-${query}`} query={query} live={live} directory={project.directory} filesDirectory={!standalone && project.kind === "folder" ? project.directory : undefined}
        initialTab={p.workspaceTab?.directory === project.directory ? p.workspaceTab.tab : undefined} initialRef={p.workspaceTab?.directory === project.directory ? p.workspaceTab.ref ?? null : null}
        activityLive={live || team !== null} activity={<div className="co-page" data-testid="coding-agent-project-runs"><History app={app} project={project.directory} runs={runs} teams={teams} /></div>}
      />
      <Section title={t("codingAgent.app.whereWork")} testId="coding-agent-git-info">
        <Row icon="history" label={last ? t("codingAgent.app.changed", { when: timeAgo(last.date, t) }) : t("codingAgent.noCommits")} help={git && <>{git.branch && <span className="k-mono">{git.branch}</span>}{git.branch && " · "}{t("codingAgent.gitCommits", { n: git.commits })}</>} />
        <Row
          icon="cloud_done" wrap label="GitHub"
          help={web ? <a className="k-link" href={web} target="_blank" rel="noreferrer" title={t("codingAgent.openOnGithub")} data-testid="coding-agent-project-github">{githubRepoName(git?.remote)}</a> : git?.remote ? <span className="k-mono">{git.remote}</span> : t("codingAgent.gitNoRemote")}
        >
          {web && (pr
            ? <ButtonLink small icon="merge" href={pr.url} testId="coding-agent-project-pr">{t("codingAgent.viewPr", { n: pr.number })}</ButtonLink>
            : <Button small icon="merge" busy={c.busy === `pr-${key}`} onClick={() => void a.createPr(targetOf(project), key)} testId="coding-agent-project-create-pr">{t("codingAgent.createPr")}</Button>)}
          {/* Not there yet: a back up is the one road there. */}
          {!git?.remote && last && (c.github?.connected
            ? <Button small icon="cloud_upload" busy={c.busy === `backup-${key}`} onClick={() => void a.backup(targetOf(project), key)} testId="coding-agent-project-github-backup">{t(c.busy === `backup-${key}` ? "codingAgent.backupBusy" : "codingAgent.backup")}</Button>
            : c.github && <Button small kind="quiet" onClick={() => p.go("settings")} testId="coding-agent-project-github-connect">{t("codingAgent.app.connectGithub")}</Button>)}
        </Row>
      </Section>
      <Section title={t("codingAgent.app.forTasks")} about={t("codingAgent.app.forTasksAbout")} bare>
        <div className="co-page">
          {/* What earlier runs here wrote down (src/lib/coding-run-notes.ts), read-only: a change is asked for in the chat. */}
          {notes.trim() !== "" && (
            <Fold icon="sticky_note_2" title={t("codingAgent.runNotes.title")} about={t("codingAgent.runNotes.byRuns")} testId="coding-run-notes" buttonTestId="coding-run-notes-open">
              <div className="co-fold">
                <div className="co-text" data-testid="coding-run-notes-body">{renderText(notes, t("chat.table"))}</div>
                {ask && <Button small icon="chat" onClick={() => dispatchChatMessage(buildRunNotesPrompt({ name: project.name, directory: project.directory }))} testId="coding-run-notes-ask">{t("codingAgent.runNotes.askToChange")}</Button>}
              </div>
            </Fold>
          )}
          {/* The owner's consent, kept as the owner's own checklist (src/lib/project-mcp-servers.ts): read only once unfolded. */}
          <Fold icon="hub" title={t("codingAgent.mcp.toolsLine")} open={tools} onToggle={setTools} testId="coding-project-tools" buttonTestId="coding-project-tools-change"><CodingProjectMcpServersCard key={`mcp-${project.folder}`} project={project.folder} /></Fold>
          <CodingProjectFinishStepsCard key={`finish-${project.folder}`} project={project.folder} />
          {/* What the box keeps of every finished run here and what a pull request carries of it (src/lib/coding-proof-pack.ts). */}
          <CodingProjectProofPackCard key={`proof-${project.kind}-${project.folder}`} project={project.folder} kind={project.kind} />
          {project.kind === "folder" && (
            <Fold icon="folder_copy" title={t("codingAgent.folders.title")} about={t("codingAgent.app.foldersShort")} testId="coding-project-folders-fold" buttonTestId="coding-project-folders-open">
              <CodingProjectFoldersCard key={`folders-${project.folder}`} project={project.folder} candidates={c.projects.filter((x) => x.kind === "folder" && x.folder !== project.folder && x.lastCommit).map((x) => x.folder)} />
            </Fold>
          )}
        </div>
      </Section>
      <DangerZone title={t("codingAgent.delete.action")}>
        <Pad><div className="k-split"><span>{t("codingAgent.app.deleteAbout")}</span><Button tone="bad" icon="delete" onClick={onDelete} aria-label={t("codingAgent.delete.actionFor", { name: project.name })} testId={`coding-agent-delete-${project.folder}`}>{t("codingAgent.delete.row")}</Button></div></Pad>
      </DangerZone>
    </div>
  );
}
