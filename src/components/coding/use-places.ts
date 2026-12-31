"use client";

import { useEffect, useRef, useState } from "react";
import { OPEN_CODING_DECISION_EVENT, OPEN_CODING_RUN_EVENT, OPEN_CODING_TEAM_EVENT, takePendingCodingDecision, takePendingCodingRun, takePendingCodingTeam } from "@/lib/ui-events";
import type { WorkspaceTab } from "../CodingProjectWorkspace";
import type { Coding } from "./use-coding";

/** `solved`: what the assistant helped with and what needs the owner, over all projects. */
export type PageId = "projects" | "solved" | "settings";
/** The first page's tabs: what goes on in all projects, the projects, and their pull requests on GitHub. */
export type FirstTab = "now" | "projects" | "prs";
/** The pane beside the conversation, when no job is open in it. */
export type PaneTab = "overview" | "context";
/** A project's files and what changed in them: a page of its Context. `back`: the run whose diff it was opened for, and what that run stood over. */
export interface FilesAt { tab: WorkspaceTab; ref?: string; back?: { run: string; team: string | null; tab: PaneTab; beside: boolean } }

/**
 * Where the window is: the first page (`projects`, on one of its tabs), what the assistant solved or the settings, the one project open over
 * them, and the one run or team open in it. A project is a conversation with a
 * pane beside it; a run and a team open in that pane, and Back leads to where
 * they were opened from. Narrow, there is room for one of the two: `beside`
 * says the pane is in front.
 *
 * Everything that is handed to this window from outside lands here too, on two
 * paths each: a slot on `window` survives a cold open (these effects mount after
 * the card fired), an event reaches a window already up.
 */
export function usePlaces(meta: Record<string, string> | undefined, { loading, teams, projects }: Pick<Coding, "loading" | "teams" | "projects">) {
  const [page, setPage] = useState<PageId>("projects");
  const [first, setFirst] = useState<FirstTab>("now");
  /** The run or team that is open was pressed on the first tab: Back leads there, and not into its project. */
  const [fromNow, setFromNow] = useState(false);
  const [openRunId, setOpenRunId] = useState<string | null>(null);
  /** Kept while one of its member runs is open from it, so Back from that run leads to the team. */
  const [openTeamId, setOpenTeamId] = useState<string | null>(null);
  const [openProjectDir, setOpenProjectDir] = useState<string | null>(null);
  const [beside, setBeside] = useState(false);
  const [tab, setTab] = useState<PaneTab>("overview");
  const [files, setFiles] = useState<FilesAt | null>(null);
  /** What the settings were opened for: the project whose gear was pressed (Back leads there), and the setting that was asked for. */
  const [settingsFor, setSettingsFor] = useState<{ project: string | null; at?: "accounts" | "folder" } | null>(null);
  /** The question the desktop's card handed over, marked on the page. */
  const [focusDecisionId, setFocusDecisionId] = useState<string | null>(null);
  const [pendingTeamId, setPendingTeamId] = useState<string | null>(null);
  /** `ui_open_app coding` with a project: its page, once the list names it, a code project by id, a folder by its name or path. */
  const [pendingProjectId, setPendingProjectId] = useState<string | null>(() => meta?.projectId || null);

  /** A place that was asked for by hand: what was still waiting to open does not open over it any more. */
  const settle = () => { setPendingTeamId(null); setPendingProjectId(null); };
  const open = (run: string | null, team: string | null) => { setOpenRunId(run); setOpenTeamId(team); };
  /** A project's page with nothing open in it, or with none the list of them. */
  const at = (directory: string | null, front = false) => {
    open(null, null); setOpenProjectDir(directory); setPage("projects"); setSettingsFor(null); setFromNow(false);
    setBeside(front); setTab("overview"); setFiles(null);
  };
  /** Of a run or a team that is about to open: pressed on the first tab, or on the page of one that was. */
  const noteFrom = () => setFromNow(page === "projects" && first === "now" && !openProjectDir && (fromNow || (!openRunId && !openTeamId)));

  // The window's `meta`: read once, here, and never again.
  const metaRef = useRef(meta);
  useEffect(() => {
    const openRun = (id: string) => { settle(); at(null); setOpenRunId(id); };
    const first = metaRef.current;
    const team = takePendingCodingTeam() ?? (first?.teamId || null);
    const run = takePendingCodingRun() ?? (first?.runId || null);
    if (run) openRun(run);
    if (team) setPendingTeamId(team);
    const onRun = (e: Event) => {
      const id = (e as CustomEvent<{ runId?: unknown }>).detail?.runId;
      // The dispatcher also parks the id for a cold open; this window is up, so take it back rather than leave it for a later mount.
      if (typeof id === "string" && id) { takePendingCodingRun(); openRun(id); }
    };
    const onTeam = (e: Event) => {
      const id = (e as CustomEvent<{ teamId?: unknown }>).detail?.teamId;
      if (typeof id === "string" && id) { takePendingCodingTeam(); settle(); setPendingTeamId(id); }
    };
    window.addEventListener(OPEN_CODING_RUN_EVENT, onRun);
    window.addEventListener(OPEN_CODING_TEAM_EVENT, onTeam);
    return () => { window.removeEventListener(OPEN_CODING_RUN_EVENT, onRun); window.removeEventListener(OPEN_CODING_TEAM_EVENT, onTeam); };
    // eslint-disable-next-line react-hooks/exhaustive-deps -- once: what these call only sets state
  }, []);

  useEffect(() => {
    // A team or a project still waiting to open (its list not read yet) would take the window away once it opens: the question is the latest ask.
    const land = (id: string) => { settle(); at(null); setFocusDecisionId(id); setPage("solved"); };
    const pending = takePendingCodingDecision();
    if (pending) land(pending);
    const handler = (e: Event) => {
      const id = (e as CustomEvent<{ decisionId?: unknown }>).detail?.decisionId;
      if (typeof id === "string" && id) { takePendingCodingDecision(); land(id); }
    };
    window.addEventListener(OPEN_CODING_DECISION_EVENT, handler);
    return () => window.removeEventListener(OPEN_CODING_DECISION_EVENT, handler);
    // eslint-disable-next-line react-hooks/exhaustive-deps -- as above
  }, []);

  useEffect(() => {
    if (!pendingTeamId || loading) return;
    // eslint-disable-next-line react-hooks/set-state-in-effect -- the hand-off lands once the lists are in
    setPendingTeamId(null);
    at(null); setOpenTeamId(pendingTeamId);
  }, [pendingTeamId, loading, teams]);
  useEffect(() => {
    if (!pendingProjectId || loading) return;
    const project = projects.find((pr) => (pr.kind === "codeProject" && pr.folder === pendingProjectId) || pr.directory === pendingProjectId || pr.directory.split("/").pop() === pendingProjectId);
    // eslint-disable-next-line react-hooks/set-state-in-effect -- as above
    setPendingProjectId(null);
    if (project) at(project.directory);
  }, [pendingProjectId, loading, projects]);

  return {
    page, first, fromNow, openRunId, openTeamId, openProjectDir, focusDecisionId, settingsFor, beside, tab, files,
    /** A page of the app: whatever was open over it is shut. */
    go: (next: PageId) => { settle(); at(null); setFocusDecisionId(null); setPage(next); },
    showFirst: (next: FirstTab) => { settle(); setFirst(next); },
    /** The one gear, pressed on a project's page or at the thing it settles. */
    showSettings: (project: string | null, to?: "accounts" | "folder") => { settle(); at(null); setSettingsFor({ project, at: to }); setPage("settings"); },
    /** In the pane of the project it belongs to, or on a page of its own when that is on no list. */
    showRun: (id: string) => { settle(); noteFrom(); open(id, null); setPage("projects"); },
    /** From its team's page: the team is kept for Back. */
    showMember: (id: string) => setOpenRunId(id),
    showTeam: (id: string) => { settle(); noteFrom(); open(null, id); setPage("projects"); },
    showProject: (directory: string) => { settle(); setFocusDecisionId(null); at(directory); },
    showProjectById: (id: string) => setPendingProjectId(id),
    /** The pane in front of the conversation, or behind it again: the same thing where both have room. */
    showPane: (front: boolean) => setBeside(front),
    showTab: (next: PaneTab) => { setTab(next); setFiles(null); },
    showFiles: () => { setTab("context"); setFiles({ tab: "files" }); },
    /** What the open run changed; Back leads to it, with what it stood over. */
    showDiff: (directory: string, ref: string) => {
      settle(); setFiles({ tab: "changes", ref, back: openRunId ? { run: openRunId, team: openTeamId, tab, beside } : undefined });
      open(null, null); setOpenProjectDir(directory); setTab("context"); setBeside(true);
    },
    closeFiles: () => { const was = files?.back; setFiles(null); if (was) { open(was.run, was.team); setTab(was.tab); setBeside(was.beside); } },
    /** Out of a team's member to the team; out of anything else to the first tab it was pressed on, or to the project it was in, as that was left. */
    closeRun: (project: string | null) => { if (openTeamId) setOpenRunId(null); else if (fromNow) at(null); else { setOpenRunId(null); setOpenProjectDir(project); } },
    closeTeam: (project: string | null) => { if (fromNow) at(null); else { open(null, null); setOpenProjectDir(project); } },
    closeProject: () => at(null),
  };
}
export type Places = ReturnType<typeof usePlaces>;
