"use client";

import { useEffect, useRef, useState } from "react";
import { OPEN_CODING_DECISION_EVENT, OPEN_CODING_RUN_EVENT, OPEN_CODING_TEAM_EVENT, takePendingCodingDecision, takePendingCodingRun, takePendingCodingTeam } from "@/lib/ui-events";
import type { WorkspaceTab } from "../CodingProjectWorkspace";
import type { Coding } from "./use-coding";

export type PageId = "now" | "projects" | "finished" | "settings";

/**
 * Where the window is: the page, and the one run, team or project open over it.
 * Back leads to where it was opened from: a team's member back to the team, a
 * run opened in a project back to the project, anything else back to the page.
 * One handed in from outside was opened from no page: Back leads to its project.
 *
 * Everything that is handed to this window from outside lands here too, on two
 * paths each: a slot on `window` survives a cold open (these effects mount after
 * the card fired), an event reaches a window already up.
 */
export function usePlaces(meta: Record<string, string> | undefined, { loading, teams, projects }: Pick<Coding, "loading" | "teams" | "projects">) {
  const [page, setPage] = useState<PageId>("now");
  const [openRunId, setOpenRunId] = useState<string | null>(null);
  /** Kept while one of its member runs is open from it, so Back from that run leads to the team. */
  const [openTeamId, setOpenTeamId] = useState<string | null>(null);
  const [openProjectDir, setOpenProjectDir] = useState<string | null>(null);
  /** What the settings were opened for: the project whose gear was pressed (Back leads there), and the setting that was asked for. */
  const [settingsFor, setSettingsFor] = useState<{ project: string | null; at?: "accounts" | "folder" } | null>(null);
  /** The run or the team another window handed over. */
  const [handedId, setHandedId] = useState<string | null>(null);
  /** The tab a project page opens on when a run's "See the diff" asked for it (`ref`: that commit), read once, as the workspace mounts. */
  const [workspaceTab, setWorkspaceTab] = useState<{ directory: string; tab: WorkspaceTab; ref?: string } | null>(null);
  /** The question the desktop's card handed over, marked on the page. */
  const [focusDecisionId, setFocusDecisionId] = useState<string | null>(null);
  const [pendingTeamId, setPendingTeamId] = useState<string | null>(null);
  /** `ui_open_app coding` with a project: its page, once the list names it, a code project by id, a folder by its name or path. */
  const [pendingProjectId, setPendingProjectId] = useState<string | null>(() => meta?.projectId || null);

  useEffect(() => {
    // One-shot: the workspace has read it by now, and the next visit to the project opens on its own default again.
    // eslint-disable-next-line react-hooks/set-state-in-effect
    if (workspaceTab && openProjectDir === workspaceTab.directory) setWorkspaceTab(null);
  }, [workspaceTab, openProjectDir]);

  // The window's `meta`: read once, here, and never again.
  const metaRef = useRef(meta);
  useEffect(() => {
    const open = (id: string) => { setPendingTeamId(null); setHandedId(id); setOpenRunId(id); setOpenTeamId(null); setOpenProjectDir(null); setPage("now"); };
    const first = metaRef.current;
    const team = takePendingCodingTeam() ?? (first?.teamId || null);
    const run = takePendingCodingRun() ?? (first?.runId || null);
    if (run) open(run);
    if (team) setPendingTeamId(team);
    const onRun = (e: Event) => {
      const id = (e as CustomEvent<{ runId?: unknown }>).detail?.runId;
      // The dispatcher also parks the id for a cold open; this window is up, so take it back rather than leave it for a later mount.
      if (typeof id === "string" && id) { takePendingCodingRun(); open(id); }
    };
    const onTeam = (e: Event) => {
      const id = (e as CustomEvent<{ teamId?: unknown }>).detail?.teamId;
      if (typeof id === "string" && id) { takePendingCodingTeam(); setPendingTeamId(id); }
    };
    window.addEventListener(OPEN_CODING_RUN_EVENT, onRun);
    window.addEventListener(OPEN_CODING_TEAM_EVENT, onTeam);
    return () => { window.removeEventListener(OPEN_CODING_RUN_EVENT, onRun); window.removeEventListener(OPEN_CODING_TEAM_EVENT, onTeam); };
  }, []);

  useEffect(() => {
    const land = (id: string) => {
      // A team or a project still waiting to open (its list not read yet) would take the window away once it opens: the question is the latest ask.
      setPendingTeamId(null); setPendingProjectId(null);
      setOpenRunId(null); setOpenTeamId(null); setOpenProjectDir(null);
      setFocusDecisionId(id); setPage("now");
    };
    const pending = takePendingCodingDecision();
    if (pending) land(pending);
    const handler = (e: Event) => {
      const id = (e as CustomEvent<{ decisionId?: unknown }>).detail?.decisionId;
      if (typeof id === "string" && id) { takePendingCodingDecision(); land(id); }
    };
    window.addEventListener(OPEN_CODING_DECISION_EVENT, handler);
    return () => window.removeEventListener(OPEN_CODING_DECISION_EVENT, handler);
  }, []);

  useEffect(() => {
    if (!pendingTeamId || loading) return;
    // eslint-disable-next-line react-hooks/set-state-in-effect -- the hand-off lands once the lists are in
    setPendingTeamId(null);
    setHandedId(pendingTeamId); setOpenTeamId(pendingTeamId); setOpenRunId(null); setOpenProjectDir(null); setPage("now");
  }, [pendingTeamId, loading, teams]);
  useEffect(() => {
    if (!pendingProjectId || loading) return;
    const project = projects.find((pr) => (pr.kind === "codeProject" && pr.folder === pendingProjectId) || pr.directory === pendingProjectId || pr.directory.split("/").pop() === pendingProjectId);
    // eslint-disable-next-line react-hooks/set-state-in-effect -- as above
    setPendingProjectId(null);
    if (!project) return;
    // A run or a team left open would be drawn over the project asked for.
    setOpenRunId(null); setOpenTeamId(null); setPage("projects"); setOpenProjectDir(project.directory);
  }, [pendingProjectId, loading, projects]);

  return {
    page, openRunId, openTeamId, openProjectDir, handedId, workspaceTab, focusDecisionId, settingsFor, setOpenProjectDir,
    /** A page of the list beside: whatever was open over it is shut. */
    go: (next: PageId) => { setOpenRunId(null); setOpenTeamId(null); setOpenProjectDir(null); setFocusDecisionId(null); setSettingsFor(null); setPage(next); },
    /** The one gear, pressed on a project's page or at the thing it settles. */
    showSettings: (project: string | null, at?: "accounts" | "folder") => { setOpenRunId(null); setOpenTeamId(null); setOpenProjectDir(null); setSettingsFor({ project, at }); setPage("settings"); },
    showRun: (id: string) => { setHandedId(null); setOpenRunId(id); setOpenTeamId(null); setPage((p) => (p === "settings" ? "now" : p)); },
    /** From its team's page: the team is kept for Back. */
    showMember: (id: string) => setOpenRunId(id),
    showTeam: (id: string) => { setHandedId(null); setOpenTeamId(id); setOpenRunId(null); setPage((p) => (p === "settings" ? "now" : p)); },
    showProject: (directory: string, tab?: { tab: WorkspaceTab; ref?: string }) => {
      if (tab) setWorkspaceTab({ directory, ...tab });
      setOpenRunId(null); setOpenTeamId(null); setOpenProjectDir(directory); setPage("projects");
    },
    showProjectById: (id: string) => setPendingProjectId(id),
    closeRun: () => setOpenRunId(null),
    closeTeam: () => { setOpenRunId(null); setOpenTeamId(null); },
    closeProject: () => setOpenProjectDir(null),
  };
}
export type Places = ReturnType<typeof usePlaces>;
