"use client";

/**
 * Coding agent (TASK-4029): give a coding job, watch it, get the result.
 *
 * It opens on what goes on now, in all projects (`coding/Now.tsx`); the projects are
 * the tab beside it (`coding/Projects.tsx`), and their pull requests on GitHub the
 * third (`coding/PullRequests.tsx`). A project is ONE conversation, where work is asked
 * for, with an overview beside it: what waits for you, what is ready, what
 * works, what is done (`coding/ProjectPage.tsx`). A run and a team open in that
 * pane, whole. What the assistant solved, and every question of all projects,
 * is one button away (`coding/Solved.tsx`), the settings one gear.
 *
 * This file is the shell. Where the window is: `coding/use-places.ts`. What it
 * knows, and how it reads it: `coding/use-coding.ts`. What it can do:
 * `coding/use-actions.ts`. A page: a file of its own beside them.
 *
 * `meta` rides on the window's record (page.tsx `openApp(appId, forceNew,
 * meta)`): what the app should open on when the desktop was asked for a place
 * in it: `runId`, `teamId` or `projectId`, from `ui_open_app coding` with a
 * target (mcp/tools/desktop.ts). Read once, on mount.
 */

import { useEffect, useId, useLayoutEffect, useRef, useState } from "react";
import { useT } from "@/lib/i18n";
import { useMobileBack } from "@/lib/mobile-back";
import { onStandaloneAppPage, openNewAppCard } from "@/lib/ui-events";
import CodingAgentSetupWizard from "./CodingAgentSetupWizard";
import CodingProjectDeleteDialog from "./CodingProjectDeleteDialog";
import CodingTeamPage from "./CodingTeamPage";
import { Button, Loading, Note, PageHeader, State, tabPanel, Tabs, useNarrow, type NavGroup } from "./kit";
import { AppFrame } from "./kit/app";
import { asksOf, projectOfRun, projectOfTeam, type Work } from "./coding/groups";
import type { Project } from "./coding/model";
import Now, { LAST_FEW } from "./coding/Now";
import { Questions } from "./coding/Overview";
import { runTitle, TroubleNote, workName, type App } from "./coding/parts";
import ProjectPage, { type Opened } from "./coding/ProjectPage";
import Projects, { FIRST_TABS, Head } from "./coding/Projects";
import PullRequests from "./coding/PullRequests";
import RunPage from "./coding/RunPage";
import Settings from "./coding/Settings";
import Solved from "./coding/Solved";
import Tell from "./coding/Tell";
import { useActions } from "./coding/use-actions";
import { useCoding } from "./coding/use-coding";
import { usePlaces, type PageId } from "./coding/use-places";
import { useOlderRuns } from "./coding/use-project";
import "./coding/coding.css";

export { installedAppId, NOW_IDLE_TICK_MS, NOW_LIVE_TICK_MS } from "./coding/model";

export default function CodingAgentApp({ meta }: { meta?: Record<string, string> } = {}) {
  const { t } = useT();
  // Decided once: the route does not change under a mounted window. On its own page no chat listens, so nothing is handed to one there.
  const [standalone] = useState(onStandaloneAppPage);
  const c = useCoding();
  const p = usePlaces(meta, c);
  const forget = useRef<() => void>(() => {});
  const a = useActions(t, c, { standalone, onRun: p.showRun, onCleared: () => { forget.current(); p.go("projects"); } });
  const older = useOlderRuns(t, { loading: c.loading, runs: c.runs, openRunId: p.openRunId, onTrouble: a.setTrouble });
  useEffect(() => { forget.current = older.forget; });
  /** The project whose Delete dialog is open, and where the last removed one went. */
  const [deleting, setDeleting] = useState<Project | null>(null);
  const [removed, setRemoved] = useState<{ folder: string; trashPath: string } | null>(null);
  /** Whether the list of everything finished stands open: a task opened from it leads back to it as it was. */
  const [finished, setFinished] = useState(false);
  /** The first tab's own such list, open or shut, and as many as it showed. */
  const done = useState(false), few = useState(LAST_FEW), tabs = useId();
  // What did not work is said at the top of whichever page is up, and brought on screen: a button far down a page is no closer to it.
  const said = useRef<HTMLDivElement>(null);
  useEffect(() => { if (a.trouble) said.current?.scrollIntoView?.({ block: "nearest" }); }, [a.trouble]);

  const frame = useRef<HTMLDivElement>(null);
  const narrow = useNarrow(frame);
  const work: Work = { runs: [...c.runs, ...older.older.filter((o) => !c.runs.some((r) => r.id === o.id))], teams: c.teams, starts: c.starts, decisions: c.decisions, projects: c.projects };
  const run = p.openRunId ? work.runs.find((r) => r.id === p.openRunId) ?? null : null;
  const team = p.openTeamId ? c.teams.find((x) => x.id === p.openTeamId) ?? null : null;
  const listed = p.openProjectDir ? c.projects.find((x) => x.directory === p.openProjectDir) ?? null : null;
  // A run and a team stand in their project's pane, also when a card handed them in from outside; one that is on no list keeps a page of its own.
  const project = run || team ? (run && projectOfRun(run, work)) ?? (team && projectOfTeam(team, c.projects)) : listed;
  // Before anything else: a box whose owner has not been through setup has no folder for a run to work in and no consent for one to
  // start, so the pages would be lists of things that cannot happen. Settings still wins over it: that is the way back out.
  const fresh = c.status !== null && !c.status.setupComplete;
  const app: App = {
    c, a, p, older, standalone,
    ask: standalone ? undefined : (about) => { if (about) openNewAppCard(about); else openNewAppCard(); },
  };
  // One page needs no list beside it: the settings are its gear. Before setup they are the way back out.
  const first = { id: "projects", label: t(fresh ? "codingAgent.app.start" : FIRST_TABS[p.first]), icon: fresh ? "flag" : "folder" };
  const groups: NavGroup[] = [
    { id: "work", label: t("codingAgent.app.work"), items: [first] },
    ...(fresh ? [{ id: "set", label: t("codingAgent.openSettings"), items: [{ id: "settings", label: t("codingAgent.openSettings"), icon: "settings" }] }] : []),
  ];

  const at: PageId = p.page;
  const open = at === "settings" || fresh || c.loading || !c.status ? null : p.openRunId ? "run" : p.openTeamId ? "team" : project ? "project" : null;
  const inTeam = open === "run" && p.openTeamId !== null, home = project?.directory ?? null;
  // One step back, whatever is open: out of a team's member to its team, out of a run or a team to what it stands over, out of the files to where they were opened from.
  const under = !project || p.fromNow ? first.label : narrow && !p.beside ? t("codingAgent.app.conversation") : t(p.tab === "overview" ? "codingAgent.app.overview" : p.files ? "codingAgent.app.filesAndChanges" : "codingAgent.app.context");
  const step = open === "run" ? { label: inTeam ? t("codingAgent.app.team") : under, onBack: () => p.closeRun(home) }
    : open === "team" ? { label: under, onBack: () => p.closeTeam(home) }
      : open === "project" && p.files ? { label: t(p.files.back ? "codingAgent.app.backToTask" : "codingAgent.app.context"), onBack: p.closeFiles } : null;
  // The gear was pressed on a project's page: Back leads there.
  const gearOf = at === "settings" && p.settingsFor?.project ? c.projects.find((x) => x.directory === p.settingsFor?.project) : undefined;
  const back = at === "settings" ? (fresh ? null : gearOf ? { id: `settings-${gearOf.directory}`, label: gearOf.name, onBack: () => p.showProject(gearOf.directory) } : { id: "settings", label: first.label, onBack: () => p.go("projects") })
    : at === "solved" ? (fresh ? null : { id: "solved", label: first.label, onBack: () => p.go("projects") })
    : open && !project ? { id: p.openRunId ?? p.openTeamId!, ...step! }
      // The same page whatever is open in it: nothing of it is drawn anew. Narrow, the frame's Back is the pane's too.
      : open ? { id: home!, ...(narrow && step ? step : narrow && p.beside ? { label: t("codingAgent.app.conversation"), onBack: () => p.showPane(false) } : { label: first.label, onBack: p.closeProject }) } : null;

  /** The run or the team that is open, whole: the same page in its project's pane and on its own. */
  const opened: Opened | null = open === "run" ? {
    id: p.openRunId!, name: run ? runTitle(t, run, work.runs, 80) : t("codingAgent.app.reading"),
    page: run ? <RunPage key={run.id} app={app} run={run} />
      : older.gone === p.openRunId ? <State icon="history" title={t("codingAgent.app.goneTitle")} testId="coding-agent-run-gone" action={<Button onClick={step!.onBack}>{step!.label}</Button>}>{t("codingAgent.app.goneAbout")}</State>
      : older.unread === p.openRunId ? <State alert icon="cloud_off" title={t("codingAgent.app.noAnswer")} testId="coding-agent-run-unread" action={<Button kind="main" icon="refresh" onClick={older.again}>{t("codingAgent.app.again")}</Button>}>{t("codingAgent.app.noAnswerAbout")}</State>
        : <Loading label={t("codingAgent.app.reading")} rows={3} />,
  } : open === "team" ? {
    id: p.openTeamId!, name: team ? workName(t, team, 80) : t("codingAgent.app.team"),
    page: (
      <CodingTeamPage
        key={p.openTeamId} teamId={p.openTeamId!} team={team} runs={c.runs} onOpenRun={p.showMember} onChanged={() => { void c.load(); }} refreshKey={c.runs} tell={team && <Tell app={app} team={team} />}
        runName={(id) => { const is = c.runs.find((r) => r.id === id); return is ? runTitle(t, is, c.runs, 80) : null; }}
      />
    ),
  } : null;
  const asks = opened ? asksOf(opened.id, work) : [];
  /** The first page, on any of its tabs. */
  const atFirst = at === "projects" && !fresh && !project && !opened;
  // Back on the first tab: the list where it stood, and the keyboard on the line that was pressed.
  const left = useRef<{ top: number; item: string } | null>(null);
  const leave = (item: string) => { left.current = { top: frame.current?.querySelector(".k-main")?.scrollTop ?? 0, item }; };
  useLayoutEffect(() => {
    const was = left.current, main = frame.current?.querySelector(".k-main");
    // Gone on to the settings or a project from there: no way back to that line any more.
    if (atFirst || !p.fromNow) left.current = null;
    if (!atFirst || !was || !main) return;
    main.querySelector<HTMLElement>(`[data-item="${CSS.escape(was.item)}"] button`)?.focus({ preventScroll: true });
    main.scrollTop = was.top;
  }, [atFirst, p.fromNow]);
  // The settings read for themselves, and hold what is there without the status: GitHub, the rules, the secrets.
  const page = at === "settings" ? <Settings app={app} onDelete={setDeleting} />
    : c.loading ? <Loading label={t("codingAgent.app.reading")} rows={4} />
      : !c.status ? <State alert icon="cloud_off" title={t("codingAgent.app.noAnswer")} testId="coding-agent-unread" action={<Button kind="main" icon="refresh" onClick={() => { void c.load(); }}>{t("codingAgent.app.again")}</Button>}>{t("codingAgent.app.noAnswerAbout")}</State>
        : fresh ? <CodingAgentSetupWizard status={c.status} onDone={() => { void c.load(); }} />
          : project ? <ProjectPage key={project.directory} app={app} project={project} work={work} opened={opened} back={step} narrow={narrow} />
            : at === "solved" ? <Solved app={app} work={work} />
              : opened ? <>{asks.length > 0 && <Questions app={app} decisions={asks} inItem />}{opened.page}</>
                : p.first === "now" ? <Now app={{ ...app, p: { ...p, showRun: (id) => { leave(id); p.showRun(id); }, showTeam: (id) => { leave(id); p.showTeam(id); } } }} work={work} few={few} finished={done} />
                : p.first === "prs" ? <PullRequests app={app} />
                  : <Projects app={app} work={work} removed={removed} onSeen={() => setRemoved(null)} finished={finished} onFinished={setFinished} />;
  // With the delete question open, Back closes it rather than leaving the project underneath it.
  useMobileBack(deleting !== null, () => setDeleting(null));

  return (
    <>
      <AppFrame label={t("app.codingAgent")} testId="coding-agent-panel" groups={groups} page={at} onPage={(id) => p.go(id as PageId)} back={back} frameRef={frame}>
        {a.trouble && <div ref={said} className="co-trouble"><TroubleNote trouble={a.trouble} /></div>}
        {/* A later read that failed: what stands here may be old. The settings say so of themselves. */}
        {c.unread && c.status && at !== "settings" && <Note tone="warn" title={t("codingAgent.app.noAnswer")} testId="coding-agent-stale" action={<Button small icon="refresh" onClick={() => { void c.load(); }}>{t("codingAgent.app.again")}</Button>}>{t("codingAgent.app.noAnswerAbout")}</Note>}
        {at === "solved" && !fresh && !project && !opened && <PageHeader title={t("codingAgent.app.solved")} about={t("codingAgent.app.solvedAbout")} />}
        {!atFirst ? page : (
          <>
            <div className="co-tabs"><Tabs label={t("app.codingAgent")} base={tabs} value={p.first} onPick={p.showFirst} tabs={(["now", "projects", "prs"] as const).map((id) => ({ id, label: t(FIRST_TABS[id]), testId: `coding-tab-${id}` }))} /></div>
            <div {...tabPanel(tabs, p.first)} className="co-page"><Head app={app} />{page}</div>
          </>
        )}
      </AppFrame>
      {/* Beside the frame, not in its page: a removal shuts the project's page, and the dialog has yet to say where the folder went. */}
      {deleting && (
        <CodingProjectDeleteDialog
          key={deleting.directory} folder={deleting.folder} kind={deleting.kind} name={deleting.name} onClose={() => setDeleting(null)}
          onDeleted={(outcome) => {
            setRemoved({ folder: outcome.folder, trashPath: outcome.trashPath });
            // The line goes at once AND the list is read again: the first keeps a project the box has already moved from standing under
            // the dialog that removed it, the second makes the list the box's answer rather than ours.
            c.setProjects((now) => now.filter((x) => x.directory !== deleting.directory));
            // Onto the projects, where the note says where the folder went.
            p.go("projects"); p.showFirst("projects");
            void c.load();
          }}
        />
      )}
    </>
  );
}
