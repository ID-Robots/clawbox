"use client";

import { useCallback, useEffect, useRef, useState } from "react";
import { fetchBackgroundTasks, isLiveTask, type BackgroundTaskView } from "@/lib/background-task-client";
import { boxNowMs, noteBoxClock } from "@/lib/box-clock";
import { LIVE_ACTIVITY_URL, stopRequestFor, type ActivityRow, type ActivitySource, type LiveActivity } from "@/lib/live-activity";

export const LIVE_POLL_MS = 5_000;
export const IDLE_POLL_MS = 20_000;
/** How many finished things are worth reading back. */
const KEPT = 5;

export type Load =
  | { state: "loading" }
  | { state: "owner_only" }
  | { state: "failed" }
  | { state: "ready"; activity: LiveActivity };

/** Something that ran and no longer does. `how`: only the box's own work says how it went. */
export interface Ended { id: string; kind: ActivityRow["kind"]; title: string | null; agent: string | null; at: number; how: "done" | "failed" | "interrupted" | "cancelled" | "stopped" | null }

const SOURCE_OF: Record<string, ActivitySource> = { gateway: "gateway", hermes: "hermes", run: "coding", team: "teams", task: "tasks", automation: "automations" };

function without(set: ReadonlySet<string>, id: string): ReadonlySet<string> {
  const next = new Set(set);
  next.delete(id);
  return next;
}

/** The box's own work (installs, downloads) that ended, newest first. */
function endedTasks(tasks: readonly BackgroundTaskView[]): Ended[] {
  return tasks
    .filter((task) => !isLiveTask(task) && typeof task.finishedAt === "number")
    .map((task) => ({ id: `task:${task.id}`, kind: "job", title: task.title || task.label || null, agent: null, at: task.finishedAt as number, how: task.state === "succeeded" ? "done" : task.state as "failed" | "interrupted" | "cancelled" }));
}

/** What runs on the box, asked again while the window is looked at, and what ended lately. */
export function useActivity() {
  const [load, setLoad] = useState<Load>({ state: "loading" });
  const [now, setNow] = useState(() => boxNowMs());
  const [pending, setPending] = useState<ReadonlySet<string>>(() => new Set());
  const [failed, setFailed] = useState<ReadonlySet<string>>(() => new Set());
  /** Seen running here and gone at a later look. */
  const [left, setLeft] = useState<readonly Ended[]>([]);
  const [tasks, setTasks] = useState<readonly BackgroundTaskView[]>([]);
  const before = useRef<readonly ActivityRow[]>([]);
  const stopped = useRef(new Set<string>());
  /** The finished work was read since it last changed, as far as this page can tell. */
  const tasksRead = useRef(false);

  /** One read; answers whether anything is running, for the next poll's pace. */
  const refresh = useCallback(async (): Promise<boolean> => {
    const sentAt = Date.now();
    let running = false;
    try {
      const res = await fetch(LIVE_ACTIVITY_URL, { cache: "no-store" });
      noteBoxClock(res, sentAt);
      if (res.status === 403) {
        setLoad({ state: "owner_only" });
      } else if (!res.ok) {
        throw new Error(`HTTP ${res.status}`);
      } else {
        const body = (await res.json()) as (Partial<LiveActivity> & { error?: unknown }) | null;
        if (body?.error) throw new Error(String(body.error));
        const rows = Array.isArray(body?.rows) ? body.rows : [];
        const sources = body?.sources ?? {};
        running = rows.length > 0;
        setLoad({ state: "ready", activity: { runtime: body?.runtime ?? "openclaw", rows, sources } });

        // A source that does not answer has not ended what it had.
        const gone = before.current.filter((row) => !rows.some((one) => one.id === row.id) && sources[SOURCE_OF[row.id.split(":")[0]]] !== "unavailable");
        const silent = before.current.filter((row) => !rows.some((one) => one.id === row.id) && !gone.includes(row));
        before.current = [...rows, ...silent];
        if (gone.length > 0) {
          const at = boxNowMs();
          setLeft((prev) => [...gone.map((row): Ended => ({ id: row.id, kind: row.kind, title: row.title, agent: row.agent, at, how: stopped.current.has(row.id) ? "stopped" : null })), ...prev.filter((one) => !gone.some((row) => row.id === one.id))].slice(0, KEPT));
        }
        // How far the box's own work is, while there is some; what it finished, whenever nothing runs, and once beside other work. Owed until it was read.
        const working = rows.some((row) => row.id.startsWith("task:"));
        if (gone.some((row) => row.id.startsWith("task:"))) tasksRead.current = false;
        if (working || !running || !tasksRead.current) {
          const list = await fetchBackgroundTasks();
          if (list) { setTasks(list); tasksRead.current = true; }
        }
      }
    } catch {
      // A blip keeps what was last read on screen; only a first read that fails says so.
      setLoad((prev) => (prev.state === "ready" ? prev : { state: "failed" }));
    }
    setNow(boxNowMs());
    return running;
  }, []);

  useEffect(() => {
    let cancelled = false;
    let timer: ReturnType<typeof setTimeout> | null = null;
    let polling = false;
    let running = false;
    const hidden = () => document.visibilityState === "hidden";
    const clear = () => {
      if (timer) clearTimeout(timer);
      timer = null;
    };
    const tick = async () => {
      clear();
      if (polling || cancelled || hidden()) return;
      polling = true;
      try {
        running = await refresh();
      } finally {
        polling = false;
      }
      if (cancelled || hidden()) return;
      timer = setTimeout(tick, running ? LIVE_POLL_MS : IDLE_POLL_MS);
    };
    const onVisibility = () => {
      if (hidden()) { clear(); return; }
      // Something may have run from start to end while nobody looked.
      tasksRead.current = false;
      void tick();
    };
    void tick();
    document.addEventListener("visibilitychange", onVisibility);
    return () => {
      cancelled = true;
      clear();
      document.removeEventListener("visibilitychange", onVisibility);
    };
  }, [refresh]);

  const stop = useCallback(async (row: ActivityRow) => {
    const request = stopRequestFor(row);
    if (!request) return;
    setPending((prev) => new Set(prev).add(row.id));
    setFailed((prev) => without(prev, row.id));
    let ok = false;
    try {
      const res = await fetch(request.url, {
        method: request.method,
        ...(request.body ? { headers: { "Content-Type": "application/json" }, body: JSON.stringify(request.body) } : {}),
      });
      ok = res.ok;
    } catch {
      ok = false;
    }
    if (ok) {
      stopped.current.add(row.id);
      // A look in between can have seen it go before this answer said why.
      setLeft((prev) => prev.map((one) => (one.id === row.id ? { ...one, how: "stopped" } : one)));
    } else setFailed((prev) => new Set(prev).add(row.id));
    await refresh();
    setPending((prev) => without(prev, row.id));
  }, [refresh]);

  /** The record of the box's own work behind a row: it says how far it is. */
  const taskOf = (row: ActivityRow) => tasks.find((task) => `task:${task.id}` === row.id) ?? null;
  const running = load.state === "ready" ? load.activity.rows : [];
  const known = endedTasks(tasks);
  const ended = [...known, ...left.filter((one) => !known.some((task) => task.id === one.id))]
    .filter((one) => !running.some((row) => row.id === one.id))
    .sort((a, b) => b.at - a.at).slice(0, KEPT);

  return { load, now, pending, failed, stop, refresh, taskOf, ended };
}
