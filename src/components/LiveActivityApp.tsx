"use client";

import { useCallback, useEffect, useState, type ReactNode } from "react";
import { useT } from "@/lib/i18n";
import { boxAge, boxNowMs, formatBoxTime, noteBoxClock } from "@/lib/box-clock";
import {
  LIVE_ACTIVITY_URL,
  stopRequestFor,
  type ActivityKind,
  type ActivityRow,
  type ActivitySource,
  type LiveActivity,
} from "@/lib/live-activity";

/**
 * Live activity (TASK-3702): what is running on the box right now — chat
 * turns, background jobs, coding runs and automations — one row each, with
 * the agent, what it is doing and when it started, and a Stop where the kind
 * has one of its own (src/lib/live-activity.ts says which, and which route).
 *
 * Polled, like the background task cards: every five seconds while something
 * runs, slowly while nothing does, and not at all while the page is hidden —
 * it asks again the moment the page is shown.
 */

export const LIVE_POLL_MS = 5_000;
export const IDLE_POLL_MS = 20_000;

type Load =
  | { state: "loading" }
  | { state: "owner_only" }
  | { state: "failed" }
  | { state: "ready"; activity: LiveActivity };

const KIND_ICON: Record<ActivityKind, string> = {
  chat: "chat_bubble",
  job: "pending_actions",
  coding: "smart_toy",
  automation: "schedule",
};

const SOURCES: readonly ActivitySource[] = ["gateway", "hermes", "coding", "teams", "tasks", "automations"];

function without(set: ReadonlySet<string>, id: string): ReadonlySet<string> {
  const next = new Set(set);
  next.delete(id);
  return next;
}

export default function LiveActivityApp() {
  const { t } = useT();
  const [load, setLoad] = useState<Load>({ state: "loading" });
  const [now, setNow] = useState(() => boxNowMs());
  const [pending, setPending] = useState<ReadonlySet<string>>(() => new Set());
  const [failed, setFailed] = useState<ReadonlySet<string>>(() => new Set());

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
        running = rows.length > 0;
        setLoad({ state: "ready", activity: { runtime: body?.runtime ?? "openclaw", rows, sources: body?.sources ?? {} } });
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
      if (hidden()) clear();
      else void tick();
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
    if (!ok) setFailed((prev) => new Set(prev).add(row.id));
    await refresh();
    setPending((prev) => without(prev, row.id));
  }, [refresh]);

  const started = (at: number | null): string | null => {
    if (at === null) return null;
    const age = boxAge(at, now);
    if (!age) return null;
    switch (age.unit) {
      case "now":
        return t("desktop.liveActivity.startedNow");
      case "minutes":
        return t("desktop.liveActivity.startedMinutes", { n: age.n });
      case "hours":
        return t("desktop.liveActivity.startedHours", { n: age.n });
      case "days":
        return t("desktop.liveActivity.startedDays", { n: age.n });
      default:
        return t("desktop.liveActivity.startedAt", { time: formatBoxTime(at) });
    }
  };

  const unavailable = load.state === "ready"
    ? SOURCES.filter((source) => load.activity.sources[source] === "unavailable")
    : [];

  let body: ReactNode;
  if (load.state === "loading") {
    body = <p className="text-sm text-[var(--text-muted)]">{t("desktop.liveActivity.loading")}</p>;
  } else if (load.state === "owner_only") {
    body = <p className="text-sm text-[var(--text-muted)]" role="status">{t("desktop.liveActivity.ownerOnly")}</p>;
  } else if (load.state === "failed") {
    body = <p className="text-sm text-[var(--text-muted)]" role="status">{t("desktop.liveActivity.readFailed")}</p>;
  } else if (load.activity.rows.length === 0) {
    body = (
      <div className="flex flex-col items-center text-center gap-2 py-10 px-4" data-testid="live-activity-empty">
        <span className="material-symbols-rounded text-[var(--text-muted)]" aria-hidden="true" style={{ fontSize: 36 }}>check_circle</span>
        <p className="text-sm text-gray-100">{t("desktop.liveActivity.empty")}</p>
        <p className="text-xs text-[var(--text-muted)] max-w-sm">{t("desktop.liveActivity.emptyHint")}</p>
      </div>
    );
  } else {
    body = (
      <ul className="flex flex-col gap-2" aria-label={t("desktop.liveActivity.title")}>
        {load.activity.rows.map((row) => {
          const stoppable = stopRequestFor(row) !== null;
          const busy = pending.has(row.id);
          const when = started(row.startedAt);
          const name = row.title ?? t(`desktop.liveActivity.kind.${row.kind}`);
          return (
            <li
              key={row.id}
              className="rounded-xl border border-[var(--border-subtle)] bg-white/[0.03] px-3 py-2.5 flex flex-wrap items-start gap-x-3 gap-y-2 min-w-0"
              data-testid="live-activity-row"
              data-kind={row.kind}
            >
              <span className="material-symbols-rounded text-[var(--text-secondary)] mt-0.5 shrink-0" aria-hidden="true" style={{ fontSize: 20 }}>
                {KIND_ICON[row.kind]}
              </span>
              <div className="flex-1 min-w-0 basis-48">
                <div className="flex flex-wrap items-center gap-x-2 gap-y-1 text-[11px] text-[var(--text-muted)]">
                  <span className="uppercase tracking-wide">{t(`desktop.liveActivity.kind.${row.kind}`)}</span>
                  {row.agent ? (
                    <span className="rounded-full border border-[var(--border-subtle)] px-1.5 py-px text-[var(--text-secondary)] break-all">{row.agent}</span>
                  ) : null}
                  {row.state !== "running" ? (
                    <span className="rounded-full bg-white/10 px-1.5 py-px text-[var(--text-secondary)]">{t(`desktop.liveActivity.state.${row.state}`)}</span>
                  ) : null}
                  {when ? <span>{when}</span> : null}
                </div>
                <p className="mt-0.5 text-sm text-gray-100 break-words">{name}</p>
                {row.step ? <p className="text-xs text-[var(--text-secondary)] break-words" data-testid="live-activity-step">{row.step}</p> : null}
                {failed.has(row.id) ? <p className="text-xs text-red-300 mt-0.5" role="alert">{t("desktop.liveActivity.stopFailed")}</p> : null}
              </div>
              {stoppable ? (
                <button
                  type="button"
                  onClick={() => void stop(row)}
                  disabled={busy}
                  aria-label={t("desktop.liveActivity.stopLabel", { name })}
                  className="shrink-0 ml-auto inline-flex items-center gap-1 rounded-lg border border-red-400/40 bg-red-500/10 px-3 py-1.5 text-xs font-medium text-red-200 hover:bg-red-500/20 disabled:opacity-50 disabled:cursor-wait"
                >
                  <span className="material-symbols-rounded" aria-hidden="true" style={{ fontSize: 16 }}>stop_circle</span>
                  {busy ? t("desktop.liveActivity.stopping") : t("desktop.liveActivity.stop")}
                </button>
              ) : null}
            </li>
          );
        })}
      </ul>
    );
  }

  return (
    <div className="h-full flex flex-col bg-[var(--bg-deep)] text-white overflow-y-auto" data-testid="live-activity">
      <div className="mx-auto w-full max-w-3xl px-3 py-4 sm:px-5 flex-1 flex flex-col gap-3 min-w-0">
        <header className="flex items-start gap-3 min-w-0">
          <span className="material-symbols-rounded text-[var(--coral-bright)] shrink-0" aria-hidden="true" style={{ fontSize: 24 }}>monitor_heart</span>
          <div className="min-w-0">
            <h2 className="text-base font-semibold text-gray-100">{t("desktop.liveActivity.title")}</h2>
            <p className="text-xs text-[var(--text-muted)]">{t("desktop.liveActivity.subtitle")}</p>
          </div>
        </header>
        {unavailable.length ? (
          <p className="rounded-lg border border-amber-500/30 bg-amber-500/10 px-3 py-2 text-xs text-amber-200" role="status" data-testid="live-activity-unavailable">
            {t("desktop.liveActivity.unavailable", {
              sources: unavailable.map((source) => t(`desktop.liveActivity.source.${source}`)).join(", "),
            })}
          </p>
        ) : null}
        {body}
      </div>
    </div>
  );
}
