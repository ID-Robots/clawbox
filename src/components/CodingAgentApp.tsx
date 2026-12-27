"use client";

/**
 * Coding agent (TASK-3907): give a coding job, watch it, get the result.
 *
 * Three pages and the settings: **Now** (what waits for you, what works, what
 * waits its turn), **Projects** and **Finished**. A run, a team and a project
 * are each one line in them that opens to a page of its own. Nothing here
 * composes: a job is asked for in the chat's card, and the assistant starts it.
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

import { useEffect, useRef, useState } from "react";
import { useT } from "@/lib/i18n";
import { useMobileBack } from "@/lib/mobile-back";
import { onStandaloneAppPage, openNewAppCard } from "@/lib/ui-events";
import CodingAgentSetupWizard from "./CodingAgentSetupWizard";
import CodingProjectDeleteDialog from "./CodingProjectDeleteDialog";
import CodingTeamPage from "./CodingTeamPage";
import { Button, Loading, Note, State, type NavGroup } from "./kit";
import { AppFrame } from "./kit/app";
import Finished from "./coding/Finished";
import { runBelongsTo, teamBelongsTo, type Project } from "./coding/model";
import Now from "./coding/Now";
import { runTitle, TroubleNote, type App } from "./coding/parts";
import ProjectPage from "./coding/ProjectPage";
import Projects from "./coding/Projects";
import RunPage from "./coding/RunPage";
import Settings from "./coding/Settings";
import { useActions } from "./coding/use-actions";
import { useCoding } from "./coding/use-coding";
import { usePlaces, type PageId } from "./coding/use-places";
import { useOlderRuns } from "./coding/use-project";
import "./coding/coding.css";

export { NEW_APP_NAME_MAX } from "./NewAppWizardCard";
export { installedAppId, NOW_IDLE_TICK_MS, NOW_LIVE_TICK_MS } from "./coding/model";

export default function CodingAgentApp({ meta }: { meta?: Record<string, string> } = {}) {
  const { t } = useT();
  // Decided once: the route does not change under a mounted window. On its own page no chat listens, so nothing is handed to one there.
  const [standalone] = useState(onStandaloneAppPage);
  const c = useCoding();
  const p = usePlaces(meta, c);
  const forget = useRef<() => void>(() => {});
  const a = useActions(t, c, { standalone, onRun: p.showRun, onCleared: () => { forget.current(); p.closeTeam(); } });
  const older = useOlderRuns(t, { loading: c.loading, runs: c.runs, openRunId: p.openRunId, onTrouble: a.setTrouble });
  useEffect(() => { forget.current = older.forget; });
  /** The project whose Delete dialog is open, and where the last removed one went. */
  const [deleting, setDeleting] = useState<Project | null>(null);
  const [removed, setRemoved] = useState<{ folder: string; trashPath: string } | null>(null);
  // What did not work is said at the top of whichever page is up, and brought on screen: a button far down a page is no closer to it.
  const said = useRef<HTMLDivElement>(null);
  useEffect(() => { if (a.trouble) said.current?.scrollIntoView?.({ block: "nearest" }); }, [a.trouble]);

  const run = p.openRunId ? c.runs.find((r) => r.id === p.openRunId) ?? older.older.find((r) => r.id === p.openRunId) ?? null : null;
  const team = p.openTeamId ? c.teams.find((x) => x.id === p.openTeamId) ?? null : null;
  const project = p.openProjectDir ? c.projects.find((x) => x.directory === p.openProjectDir) ?? null : null;
  // Before anything else: a box whose owner has not been through setup has no folder for a run to work in and no consent for one to
  // start, so the pages would be lists of things that cannot happen. Settings still wins over it: that is the way back out.
  const fresh = c.status !== null && !c.status.setupComplete;
  const app: App = {
    c, a, p, older, standalone,
    ask: standalone ? undefined : (about) => { if (about) openNewAppCard(about); else openNewAppCard(); },
  };
  const waits = c.decisions.filter((d) => d.status === "open").length;
  const groups: NavGroup[] = [
    {
      id: "work", label: t("codingAgent.app.work"), items: fresh ? [{ id: "now", label: t("codingAgent.app.start"), icon: "flag" }] : [
        { id: "now", label: t("codingAgent.app.now"), icon: "bolt", ...(waits > 0 ? { note: t("codingAgent.app.waits", { n: waits }), tone: "warn" as const } : {}) },
        { id: "projects", label: t("codingAgent.app.projects"), icon: "folder" },
        { id: "finished", label: t("codingAgent.app.finished"), icon: "task_alt" },
      ],
    },
    { id: "set", label: t("codingAgent.openSettings"), items: [{ id: "settings", label: t("codingAgent.openSettings"), icon: "settings" }] },
  ];

  const at: PageId = fresh && p.page !== "settings" ? "now" : p.page;
  const open = at === "settings" || fresh || c.loading || !c.status ? null : p.openRunId ? "run" : p.openTeamId ? "team" : project ? "project" : null;
  const pageName = { now: t("codingAgent.app.now"), projects: t("codingAgent.app.projects"), finished: t("codingAgent.app.finished"), settings: t("codingAgent.openSettings") }[at];
  const inTeam = open === "run" && p.openTeamId !== null;
  // Handed in by the chat's card or the desktop's: it was opened from none of these pages, so Back leads to the project it belongs to.
  const from = open === "run" && !inTeam && run && p.handedId === run.id ? c.projects.find((x) => runBelongsTo(run, x))
    : open === "team" && team && p.handedId === team.id ? c.projects.find((x) => teamBelongsTo(team, x)) : undefined;
  // The gear was pressed on a project's page: Back leads there.
  const gearOf = at === "settings" && p.settingsFor?.project ? c.projects.find((x) => x.directory === p.settingsFor?.project) : undefined;
  const back = gearOf ? { id: `settings-${gearOf.directory}`, label: gearOf.name, onBack: () => p.showProject(gearOf.directory) }
    : from ? { id: p.openRunId ?? p.openTeamId!, label: from.name, onBack: () => p.showProject(from.directory) }
    : open === "run" ? { id: p.openRunId!, label: inTeam ? t("codingAgent.app.team") : project?.name ?? pageName, onBack: p.closeRun }
    : open === "team" ? { id: p.openTeamId!, label: project?.name ?? pageName, onBack: p.closeTeam }
      : open === "project" ? { id: project!.directory, label: pageName, onBack: p.closeProject } : null;
  // With the delete question open, Back closes it rather than leaving the project underneath it.
  useMobileBack(deleting !== null, () => setDeleting(null));

  return (
    <>
      <AppFrame label={t("app.codingAgent")} testId="coding-agent-panel" groups={groups} page={at} onPage={(id) => p.go(id as PageId)} back={back}>
        {a.trouble && <div ref={said}><TroubleNote trouble={a.trouble} /></div>}
        {/* A later read that failed: what stands here may be old. The settings say so of themselves. */}
        {c.unread && c.status && at !== "settings" && <Note tone="warn" title={t("codingAgent.app.noAnswer")} testId="coding-agent-stale" action={<Button small icon="refresh" onClick={() => { void c.load(); }}>{t("codingAgent.app.again")}</Button>}>{t("codingAgent.app.noAnswerAbout")}</Note>}
        {/* The settings read for themselves, and hold what is there without the status: GitHub, the rules, the secrets. */}
        {at === "settings" ? <Settings app={app} />
          : c.loading ? <Loading label={t("codingAgent.app.reading")} rows={4} />
            : !c.status ? <State alert icon="cloud_off" title={t("codingAgent.app.noAnswer")} testId="coding-agent-unread" action={<Button kind="main" icon="refresh" onClick={() => { void c.load(); }}>{t("codingAgent.app.again")}</Button>}>{t("codingAgent.app.noAnswerAbout")}</State>
              : fresh ? <CodingAgentSetupWizard status={c.status} onDone={() => { void c.load(); }} />
                : open === "run" ? (run ? <RunPage key={run.id} app={app} run={run} />
                  : older.gone === p.openRunId ? <State icon="history" title={t("codingAgent.app.goneTitle")} testId="coding-agent-run-gone" action={<Button onClick={p.closeRun}>{pageName}</Button>}>{t("codingAgent.app.goneAbout")}</State>
                  : older.unread === p.openRunId ? <State alert icon="cloud_off" title={t("codingAgent.app.noAnswer")} testId="coding-agent-run-unread" action={<Button kind="main" icon="refresh" onClick={older.again}>{t("codingAgent.app.again")}</Button>}>{t("codingAgent.app.noAnswerAbout")}</State>
                    : <Loading label={t("codingAgent.app.reading")} rows={3} />)
                  : open === "team" ? (
                    <CodingTeamPage
                      key={p.openTeamId} teamId={p.openTeamId!} team={team} runs={c.runs} onOpenRun={p.showMember} onChanged={() => { void c.load(); }} refreshKey={c.runs}
                      runName={(id) => { const is = c.runs.find((r) => r.id === id); return is ? runTitle(t, is, c.runs, 80) : null; }}
                    />
                  )
                    : open === "project" ? <ProjectPage key={project!.directory} app={app} project={project!} onDelete={() => setDeleting(project)} />
                      : at === "projects" ? <Projects app={app} removed={removed} onSeen={() => setRemoved(null)} />
                        : at === "finished" ? <Finished app={app} />
                          : <Now app={app} />}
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
            if (p.openProjectDir === deleting.directory) p.closeProject();
            void c.load();
          }}
        />
      )}
    </>
  );
}
