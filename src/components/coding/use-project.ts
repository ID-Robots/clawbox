"use client";

import { useEffect, useRef, useState } from "react";
import { isSettled } from "@/lib/coding-agent-status";
import { MAX_OLDER_RUNS_HELD, OLDER_PAGE, type GitInfo, type Project, type Run } from "./model";
import type { Trouble } from "./use-actions";

export const projectQuery = (project: Project) => (project.kind === "codeProject" ? `projectId=${encodeURIComponent(project.folder)}` : `directory=${encodeURIComponent(project.directory)}`);

/**
 * The open project's git block: branch, commits, origin. Fetched when the
 * page opens; origin is the "is this on GitHub yet" answer the store plan
 * needs, so the page shows it plainly. Keyed by folder so a stale fetch
 * never shows one project's remote on another's page — and no
 * reset-in-effect.
 *
 * Read again when the project's last commit changes — the projects poll
 * already surfaces a run's commit, so the block follows it for free — and
 * when `version` is bumped, which a successful backup does so the remote
 * line stops saying "not on GitHub yet" about a folder that just got there.
 * Never on every poll: each read is three git spawns, and on a Jetson each
 * spawn is felt.
 */
export function useProjectGit(project: Project | null, version: number): GitInfo | null {
  const [git, setGit] = useState<{ dir: string; info: GitInfo } | null>(null);
  const dir = project?.directory ?? null;
  const query = !project
    ? null
    : project.kind === "codeProject"
      ? `projectId=${encodeURIComponent(project.folder)}`
      : `directory=${encodeURIComponent(project.directory)}`;
  const committedAt = project?.lastCommit?.date ?? null;
  useEffect(() => {
    if (!dir || !query) return;
    let gone = false;
    fetch(`/setup-api/coding-agent/git?${query}`, { cache: "no-store" })
      .then(async (res) => (res.ok ? res.json() : null))
      .then((data) => { if (!gone && data?.git) setGit({ dir, info: data.git }); })
      .catch(() => { /* the page simply shows no git block */ });
    return () => { gone = true; };
  }, [dir, query, committedAt, version]);
  return git && git.dir === dir ? git.info : null;
}

/** What earlier runs in this project wrote down (`<project>/.clawbox/run-notes.md`), read once per visit; "" when there is nothing. */
export function useRunNotes(project: Project): string {
  const [notes, setNotes] = useState<{ query: string; notes: string } | null>(null);
  // The project's scope, not the object: the poll replaces the projects list every tick.
  const query = projectQuery(project);
  useEffect(() => {
    let alive = true;
    void (async () => {
      try {
        const res = await fetch(`/setup-api/coding-agent/run-notes?${query}`, { cache: "no-store" });
        const data = await res.json().catch(() => null) as { notes?: string } | null;
        if (alive && res.ok) setNotes({ query, notes: typeof data?.notes === "string" ? data.notes : "" });
      } catch {
        /* no fold: the notes are a convenience, and the page stands without them */
      }
    })();
    return () => { alive = false; };
  }, [query]);
  return notes?.query === query ? notes.notes : "";
}

/**
 * Runs past the newest thirty that "Keep everything" kept: the pages a list's
 * "Show older" asked for, and one looked up by id. Kept beside the polled list
 * rather than in it: the poll replaces that one whole, and these are not on it.
 */
export function useOlderRuns(t: (key: string) => string, { loading, runs, openRunId, onTrouble }: { loading: boolean; runs: Run[]; openRunId: string | null; onTrouble: (trouble: Trouble | null) => void }) {
  /** `paged`: how far each list has paged, the box's total and how many were fetched. "" is every project's list. */
  const [{ older, paged }, setHeld] = useState<{ older: Run[]; paged: Record<string, { total: number; loaded: number }> }>({ older: [], paged: {} });
  const [busy, setBusy] = useState(false);
  /** The run asked for that the box does not have any more. */
  const [gone, setGone] = useState<string | null>(null);
  /** The run asked for that could not be read; `again` asks once more. */
  const [unread, setUnread] = useState<string | null>(null);
  const [tries, setTries] = useState(0);
  // Past the limit the runs held longest go, and with them how far the other lists had read: a list that says "all read" could not bring its own back.
  const hold = (runs: Run[], page: Record<string, { total: number; loaded: number }> = {}) => setHeld((prev) => {
    const all = [...runs, ...prev.older.filter((r) => !runs.some((f) => f.id === r.id))];
    return { older: all.slice(0, MAX_OLDER_RUNS_HELD), paged: { ...(all.length > MAX_OLDER_RUNS_HELD ? {} : prev.paged), ...page } };
  });

  // A run page asked for (a chat card, the desktop) for a run the recent list
  // does not hold: asked of the box once per id, the runs route finds an older run by id.
  const lookedUp = useRef<Set<string>>(new Set());
  useEffect(() => {
    if (loading || !openRunId || runs.some((r) => r.id === openRunId) || older.some((r) => r.id === openRunId)) return;
    if (lookedUp.current.has(openRunId)) return;
    lookedUp.current.add(openRunId);
    const id = openRunId;
    void (async () => {
      try {
        const res = await fetch(`/setup-api/coding-agent/runs?id=${encodeURIComponent(id)}&artifacts=1`, { cache: "no-store" });
        const { run } = (res.ok ? await res.json().catch(() => ({})) : {}) as { run?: Run };
        // Held and live runs are the recent list's; the next poll has them.
        if (run && isSettled(run.status)) hold([run]);
        // Only a 404 says it is gone: a box that did not answer still has it.
        else if (!run) { lookedUp.current.delete(id); (res.status === 404 ? setGone : setUnread)(id); }
      } catch {
        lookedUp.current.delete(id);
        setUnread(id);
      }
    })();
  }, [loading, openRunId, runs, older, tries]);

  /** The next page of the older runs, of one project folder or of them all; says how many came. */
  const showOlder = async (project: string | null): Promise<number> => {
    const key = project ?? "", loaded = paged[key]?.loaded ?? 0;
    setBusy(true);
    onTrouble(null);
    const says = t("codingAgent.history.loadFailed");
    try {
      // With the evidence listing: a row opens the ordinary run page, which draws it.
      const res = await fetch(`/setup-api/coding-agent/runs?history=1${project ? `&project=${encodeURIComponent(project)}` : ""}&offset=${loaded}&limit=${OLDER_PAGE}&artifacts=1`, { cache: "no-store" });
      const data = await res.json().catch(() => null) as { runs?: Run[]; total?: number; error?: string } | null;
      if (!res.ok || !Array.isArray(data?.runs)) { onTrouble({ says, said: data?.error }); return 0; }
      const fetched = data.runs;
      hold(fetched, { [key]: { total: data.total ?? fetched.length, loaded: loaded + fetched.length } });
      return fetched.length;
    } catch {
      onTrouble({ says });
      return 0;
    } finally {
      setBusy(false);
    }
  };
  return { older, paged, busy, gone, unread, again: () => { setUnread(null); setTries((n) => n + 1); }, showOlder, forget: () => setHeld({ older: [], paged: {} }) };
}
export type OlderRuns = ReturnType<typeof useOlderRuns>;
