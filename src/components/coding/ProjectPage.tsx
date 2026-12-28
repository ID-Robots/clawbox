"use client";

import { useEffect, useId, useRef, useState, type KeyboardEvent, type ReactNode } from "react";
import { buildRunNotesPrompt } from "@/lib/coding-project-prompts";
import { isLive } from "@/lib/coding-agent-status";
import { githubRepoName, githubWebUrl } from "@/lib/github-url";
import { useT } from "@/lib/i18n";
import { dispatchChatMessage } from "@/lib/ui-events";
import { timeAgo } from "../clawkeep-ui";
import CodingProjectWorkspace from "../CodingProjectWorkspace";
import { isTeamActive } from "../CodingTeamPage";
import { Button, ButtonLink, Buttons, Icon, Row, Section, Status, tabPanel, Tabs, Tag } from "../kit";
import { groupWork, itemOfDecision, workOf, type Work } from "./groups";
import { runBelongsTo, type Project } from "./model";
import Overview, { Questions } from "./Overview";
import { ProjectMark, TeamStatus, type App } from "./parts";
import ProjectContext from "./ProjectContext";
import Talk from "./Talk";
import { targetOf } from "./use-actions";
import { projectQuery, useProjectGit } from "./use-project";

/** What is open in the pane, over its two pages: a run or a team, whole. */
export interface Opened { id: string; name: string; page: ReactNode }

interface Props {
  app: App;
  project: Project;
  work: Work;
  opened: Opened | null;
  /** One step back inside the pane; absent on its own pages. On a phone the frame draws it. */
  back: { label: string; onBack: () => void } | null;
  /** Room for one of the two: the conversation, or the pane. */
  narrow: boolean;
}

/**
 * One project: its conversation, and beside it what waits, what works and what
 * the project knows. A row opens in that pane; Back leads to where it was
 * pressed, which nothing has moved meanwhile. On a phone the conversation comes
 * first, and the pane is one tap behind it.
 */
export default function ProjectPage({ app, project, work, opened, back, narrow }: Props) {
  const { t } = useT();
  const { c, a, p, ask } = app;
  const root = useRef<HTMLDivElement>(null), base = useId();
  const pane = useRef<HTMLDivElement>(null);
  const here = workOf(work, project), groups = groupWork(here, work, c.now);
  const team = groups.working.teams.find((x) => isTeamActive(x.status)) ?? null, live = here.runs.some((r) => isLive(r.status));
  const opens = project.onDesktop || Boolean(project.app?.port), waits = groups.waiting.length;
  const front = !narrow || p.beside || opened !== null;
  // What is asked about the thing that is open is answered there, and is not on the overview behind it.
  const asks = opened ? here.decisions.filter((d) => d.runId === opened.id || itemOfDecision(d, work)?.id === opened.id) : [];
  // Not read before somebody asks for it, and kept from then on.
  const [contextSeen, setContextSeen] = useState(p.tab === "context");
  if (p.tab === "context" && !contextSeen) setContextSeen(true);

  // The keyboard goes along: onto what was opened, and off it back to the row it was pressed on.
  const was = useRef<{ id: string | null; from: "talk" | "pane" }>({ id: null, from: "pane" });
  const id = opened?.id ?? null;
  useEffect(() => {
    const left = was.current, now = document.activeElement;
    if (left.id === id) return;
    // Somebody is typing, here or in another window: the page changed under them, the cursor does not.
    const elsewhere = now && now !== document.body && !root.current?.contains(now), typing = (now instanceof HTMLTextAreaElement || now instanceof HTMLInputElement) && now.value !== "";
    was.current = { id, from: left.id ? left.from : now?.closest(".co-talk") ? "talk" : "pane" };
    if (elsewhere || typing) return;
    if (id) { pane.current?.focus({ preventScroll: true }); return; }
    // A question names its team and its run: either leads back to it.
    const row = `[data-item~="${CSS.escape(left.id!)}"] button`;
    const to = root.current?.querySelector<HTMLElement>(`${left.from === "talk" ? ".co-talk" : ".co-beside"} ${row}`) ?? root.current?.querySelector<HTMLElement>('.co-beside [role="tab"][aria-selected="true"]');
    to?.focus();
  }, [id]);

  /** Escape is Back, one step. An open menu or window keeps its own, a terminal too, and so does a box with words in it. */
  const keys = (e: KeyboardEvent) => {
    const at = e.target as HTMLElement;
    if (e.key !== "Escape" || e.defaultPrevented || !root.current?.contains(at) || at.closest(".xterm, [role='dialog']")) return;
    if ((at instanceof HTMLInputElement || at instanceof HTMLTextAreaElement) && at.value) return;
    if (back) { e.preventDefault(); back.onBack(); } else if (narrow && p.beside) { e.preventDefault(); p.showPane(false); }
  };

  const overview = t("codingAgent.app.overview"), gear = t("codingAgent.openSettings"), open = t(project.onDesktop ? "codingAgent.open" : "launcher.addToDesktop");
  return (
    // No control of its own: it hears the Escape pressed on what is in it, which is what this role says to a reader.
    <div role="presentation" className="co-project" data-testid="coding-agent-project-page" ref={root} onKeyDown={keys}>
      <header className="co-head co-project-head">
        <ProjectMark project={project} big />
        <div>
          <h2 className="k-title" title={project.name}>{project.name}</h2>
          <p className="co-tags" data-testid="coding-agent-project-pills">
            <span data-testid="coding-agent-project-pill">
              {team ? <TeamStatus team={team} /> : live ? <Status tone="busy">{t("codingAgent.app.atWork")}</Status> : project.onDesktop ? <Tag>{t("codingAgent.onDesktop")}</Tag> : project.kind === "codeProject" ? <Tag>{t("codingAgent.codeProject")}</Tag> : null}
            </span>
            {/* A clawbox.json makes the folder a ClawBox APP, not just a folder with history. */}
            {project.app && <span title={project.app.description ?? undefined} data-testid={`coding-agent-app-chip-${project.folder}`}><Tag>{t("codingAgent.clawboxApp")}</Tag></span>}
          </p>
        </div>
        <Buttons>
          {!front && <Button small onClick={() => p.showPane(true)} testId="coding-pane-open">{overview}{waits > 0 && <Tag tone="warn">{waits}<span className="k-sr"> {t("codingAgent.app.waiting")}</span></Tag>}</Button>}
          {opens && <Button only={!front} small={front} kind={narrow ? "quiet" : undefined} icon="open_in_new" onClick={() => void a.openOrAdd(project)} aria-label={open} title={open} testId="coding-agent-project-open">{front && open}</Button>}
          <Button only kind="quiet" icon="settings" onClick={() => p.showSettings(project.directory)} aria-label={gear} title={gear} testId="coding-agent-project-settings" />
        </Buttons>
      </header>
      <div className="co-split" data-open={opened ? "" : undefined}>
        <Talk app={app} project={project} here={here} groups={groups} hidden={narrow && front} onOpen={(item) => (item.kind === "run" ? p.showRun(item.id) : p.showTeam(item.id))} />
        <aside className="co-pane" hidden={!front} aria-label={opened?.name ?? t("codingAgent.app.project")} data-testid="coding-pane">
          {opened && (
            <div key={opened.id} className="co-pane-in co-item" ref={pane} tabIndex={-1} role="group" aria-label={opened.name} data-testid="coding-pane-item">
              {!narrow && back && <PaneBack {...back} />}
              {asks.length > 0 && <Questions app={app} decisions={asks} inItem />}
              {opened.page}
            </div>
          )}
          <div className="co-pane-in co-beside" hidden={opened !== null}>
            <Tabs label={t("codingAgent.app.project")} base={base} value={p.tab} onPick={p.showTab} tabs={[{ id: "overview", label: overview, testId: "coding-pane-overview" }, { id: "context", label: t("codingAgent.app.context"), testId: "coding-pane-context" }]} />
            <div {...tabPanel(base, "overview")} hidden={p.tab !== "overview"}><Overview app={app} project={project} groups={groups} elsewhere={new Set(asks.map((d) => d.id))} /></div>
            {contextSeen && (
              <div {...tabPanel(base, "context")} hidden={p.tab !== "context"}>
                {p.files && !opened && <Folder app={app} project={project} live={live} back={narrow ? null : back} />}
                <div hidden={p.files !== null}>
                  <ProjectContext
                    project={project} runs={work.runs} candidates={c.projects.filter((x) => x.kind === "folder" && x.folder !== project.folder && x.lastCommit).map((x) => x.folder)}
                    onOpenRun={p.showRun} onFiles={p.showFiles} onAsk={ask && (() => dispatchChatMessage(buildRunNotesPrompt({ name: project.name, directory: project.directory })))}
                  />
                </div>
              </div>
            )}
          </div>
        </aside>
      </div>
    </div>
  );
}

const PaneBack = ({ label, onBack }: { label: string; onBack: () => void }) => <button type="button" className="k-back co-pane-back" onClick={onBack} data-testid="coding-pane-back"><Icon name="chevron_left" />{label}</button>;

/** The project's folder: its files, what changed in them, and where the work is kept. */
function Folder({ app, project, live, back }: { app: App; project: Project; live: boolean; back: Props["back"] }) {
  const { t } = useT();
  const { c, a, p, standalone } = app;
  const title = useId();
  const git = useProjectGit(project, a.gitVersion);
  // The pull request for the branch the project is on: one opened from this page, or one a run opened for that same branch.
  const runPr = git?.branch ? c.runs.find((r) => runBelongsTo(r, project) && r.pr?.url && r.pr.number && r.pr.branch === git.branch)?.pr : undefined;
  const pr = a.projectPrs[project.directory] ?? (runPr?.url && runPr.number ? { number: runPr.number, url: runPr.url } : null);
  const last = git?.lastCommit ?? project.lastCommit ?? null;
  const web = githubWebUrl(git?.remote), key = `project-${project.folder}`, query = projectQuery(project);
  return (
    <section className="co-page" aria-labelledby={title} data-testid="coding-agent-project-files">
      <div>
        {back && <PaneBack {...back} />}
        <h3 id={title} className="k-sr">{t("codingAgent.app.filesAndChanges")}</h3>
      </div>
      <CodingProjectWorkspace
        key={`workspace-${query}`} query={query} live={live} directory={project.directory} filesDirectory={!standalone && project.kind === "folder" ? project.directory : undefined}
        initialTab={p.files?.tab} initialRef={p.files?.ref ?? null}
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
            : c.github && <Button small kind="quiet" onClick={() => p.showSettings(project.directory, "accounts")} testId="coding-agent-project-github-connect">{t("codingAgent.app.connectGithub")}</Button>)}
        </Row>
      </Section>
    </section>
  );
}
