"use client";

import { memo, useCallback, useEffect, useRef, useState } from "react";
import { useT } from "@/lib/i18n";
import { boxNowMs } from "@/lib/box-clock";
import {
  BACKGROUND_TASK_EVENT,
  SUCCESS_CARD_MS,
  dismissBackgroundTaskCard,
  endsQuietly,
  fetchBackgroundTasks,
  isLiveTask,
  visibleBackgroundTasks,
  type BackgroundTaskView,
} from "@/lib/background-task-client";
import { BackgroundTaskProgress, taskHeadline, useCancelBackgroundTask } from "@/components/BackgroundTaskProgress";
import { isProviderAuthTask } from "@/lib/provider-auth-task-client";
import { isSettingsJob } from "@/lib/settings-job-client";
import { notifyProvidersChanged } from "@/lib/ui-events";
import DeskGlyph from "@/components/DeskGlyph";

/**
 * The desktop's corner card for long work Settings started — an install, a
 * model download — which the server runs whether or not Settings is open
 * (src/lib/background-tasks.ts). One card per task in the top-right notice
 * column: its steps, a bar with the percentage and, once the rate is known,
 * the time left, the live log behind a disclosure, and Cancel for work that
 * can stop safely (BackgroundTaskProgress, which Settings draws inline too).
 *
 * Polled, like every other card in that column: every two seconds while
 * something runs, and slowly otherwise, so work started in another browser or
 * before this desktop loaded still shows up. A surface that starts a task fires
 * BACKGROUND_TASK_EVENT, which asks at once.
 */

const FAST_POLL_MS = 2_000;
const SLOW_POLL_MS = 20_000;

export function useBackgroundTasks(enabled: boolean): {
  tasks: BackgroundTaskView[];
  dismiss: (id: string) => void;
} {
  const [all, setAll] = useState<BackgroundTaskView[]>([]);
  const [hidden, setHidden] = useState<ReadonlySet<string>>(() => new Set());
  // The box's clock (src/lib/box-clock.ts): a task's end is stamped on it, and
  // a browser behind the box kept a finished card up for as long as it lagged.
  const [now, setNow] = useState(() => boxNowMs());
  const runningRef = useRef(false);
  /** The provider sign-ins and sign-outs the last read held, by id and whether they ran (TASK-2148). */
  const providerSeenRef = useRef<Map<string, boolean> | null>(null);

  const refresh = useCallback(async () => {
    const tasks = await fetchBackgroundTasks();
    if (tasks) {
      setAll(tasks);
      runningRef.current = tasks.some(isLiveTask);
      // A provider change that ended changed what every provider surface on
      // the desktop says — the chat's model picker too, with Settings closed.
      // Ended since the last read: seen running, or never seen at all (it ran
      // between two slow polls). The first read is no news.
      const provider = new Map(tasks.filter(isProviderAuthTask).map((t) => [t.id, isLiveTask(t)] as const));
      const before = providerSeenRef.current;
      providerSeenRef.current = provider;
      if (before && [...provider].some(([id, live]) => !live && before.get(id) !== false)) notifyProvidersChanged();
    }
    setNow(boxNowMs());
  }, []);

  useEffect(() => {
    if (!enabled) return;
    let cancelled = false;
    let timer: ReturnType<typeof setTimeout> | null = null;
    // ONE loop. A kick that lands while a poll is in flight is remembered and
    // answered by one more poll right after it — starting a second `tick` then
    // left two loops running for good, one more per such kick.
    let polling = false;
    let kicked = false;
    const tick = async () => {
      if (polling) {
        kicked = true;
        return;
      }
      polling = true;
      try {
        await refresh();
      } finally {
        polling = false;
      }
      if (cancelled) return;
      if (kicked) {
        kicked = false;
        void tick();
        return;
      }
      timer = setTimeout(tick, runningRef.current ? FAST_POLL_MS : SLOW_POLL_MS);
    };
    const kick = () => {
      if (timer) clearTimeout(timer);
      timer = null;
      void tick();
    };
    void tick();
    window.addEventListener(BACKGROUND_TASK_EVENT, kick);
    return () => {
      cancelled = true;
      if (timer) clearTimeout(timer);
      window.removeEventListener(BACKGROUND_TASK_EVENT, kick);
    };
  }, [enabled, refresh]);

  const dismiss = useCallback((id: string) => {
    setHidden((prev) => new Set(prev).add(id));
    void dismissBackgroundTaskCard(id);
  }, []);

  // A success (or the owner's own Cancel) says so for a while and then steps
  // aside on its own; a failure stays until it has been read.
  useEffect(() => {
    const timers = all
      .filter((t) => endsQuietly(t) && !t.dismissed && !hidden.has(t.id))
      .map((t) => {
        const left = Math.max(0, (t.finishedAt ?? now) + SUCCESS_CARD_MS - boxNowMs());
        return setTimeout(() => dismiss(t.id), left);
      });
    return () => timers.forEach(clearTimeout);
  }, [all, hidden, now, dismiss]);

  const tasks = enabled ? visibleBackgroundTasks(all, now).filter((t) => !hidden.has(t.id)) : [];
  return { tasks, dismiss };
}

const BackgroundTaskCard = memo(function BackgroundTaskCard({
  task,
  onDismiss,
  onCancel,
  cancelAsked,
}: {
  task: BackgroundTaskView;
  onDismiss: (id: string) => void;
  onCancel: (id: string) => void;
  cancelAsked: boolean;
}) {
  const { t } = useT();
  const running = task.state === "running";
  const queued = task.state === "queued";
  const failed = task.state === "failed" || task.state === "interrupted";
  const cancelled = task.state === "cancelled";
  const headline = taskHeadline(t, task);
  // A Settings action run as a job (a provider sign-in, a channel's setup)
  // measures nothing it could fill a bar with: its running mark is a turning
  // ring rather than a download arrow.
  const spinner = running && isSettingsJob(task);
  const tone = failed
    ? { ring: "bg-red-500/15 border-red-500/30", icon: "text-red-400", name: "error" }
    : running
      ? spinner
        ? { ring: "bg-orange-500/15 border-orange-500/30", icon: "text-orange-400 motion-safe:animate-spin", name: "progress_activity" }
        : { ring: "bg-orange-500/15 border-orange-500/30", icon: "text-orange-400", name: "downloading" }
      : queued
        // Waiting its turn: its own card, quieter than the work it waits for.
        ? { ring: "bg-white/10 border-white/20", icon: "text-white/70", name: "schedule" }
        : cancelled
        ? { ring: "bg-white/10 border-white/20", icon: "text-white/60", name: "block" }
        : { ring: "bg-emerald-500/15 border-emerald-500/30", icon: "text-emerald-400", name: "task_alt" };

  return (
    <div
      data-testid="background-task-card"
      data-task-kind={task.kind}
      data-task-state={task.state}
      className="pointer-events-auto rounded-xl bg-[var(--bg-elevated)] border border-white/10 shadow-2xl overflow-hidden animate-in slide-in-from-top-2 fade-in duration-300"
      role="status"
      aria-live="polite"
    >
      <div className="flex items-start gap-3 px-4 pt-3">
        <div className={`w-9 h-9 rounded-full flex items-center justify-center shrink-0 border ${tone.ring}`}>
          <DeskGlyph><span
            className={`material-symbols-rounded ${tone.icon}`}
            style={{ fontSize: 20 }}
            aria-hidden="true"
            data-testid={spinner ? "background-task-spinner" : undefined}
          >
            {tone.name}
          </span></DeskGlyph>
        </div>
        <div className="flex-1 min-w-0">
          <div className="text-sm font-semibold text-white truncate" title={task.title}>{task.title}</div>
          <div className={`text-xs mt-0.5 break-words ${failed ? "text-red-300" : "text-white/60"}`} data-testid="background-task-headline">
            {headline}
          </div>
        </div>
        {!running && !queued && (
          <button
            type="button"
            onClick={() => onDismiss(task.id)}
            className="w-7 h-7 flex items-center justify-center rounded-md text-white/40 hover:text-white hover:bg-white/10 transition-colors shrink-0 bg-transparent border-none cursor-pointer"
            aria-label={t("backgroundTasks.dismiss")}
            data-testid="background-task-dismiss"
          >
            <DeskGlyph><span className="material-symbols-rounded" style={{ fontSize: 18 }}>close</span></DeskGlyph>
          </button>
        )}
      </div>

      <div className="px-4 pb-3">
        <BackgroundTaskProgress task={task} onCancel={onCancel} cancelAsked={cancelAsked} />
      </div>
    </div>
  );
});

export default function BackgroundTaskCards({
  tasks,
  onDismiss,
}: {
  tasks: BackgroundTaskView[];
  onDismiss: (id: string) => void;
}) {
  const { cancel, asked } = useCancelBackgroundTask();
  const onCancel = useCallback((id: string) => { void cancel(id); }, [cancel]);
  if (tasks.length === 0) return null;
  return (
    <>
      {tasks.map((task) => (
        <BackgroundTaskCard key={task.id} task={task} onDismiss={onDismiss} onCancel={onCancel} cancelAsked={asked.has(task.id)} />
      ))}
    </>
  );
}
