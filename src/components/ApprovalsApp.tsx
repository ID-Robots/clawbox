"use client";

import { useCallback, useEffect, useRef, useState } from "react";
import { useT } from "@/lib/i18n";
import { APPROVAL_SOURCES, type ApprovalRow, type ApprovalSource, type DecisionEntry } from "@/lib/coding-decision-state";
import { samePlainData } from "@/lib/same-plain-data";
import { dispatchOpenApp, dispatchOpenCodingRun, dispatchOpenCodingTeam, notifyCodingDecisionChanged, onCodingDecisionChanged } from "@/lib/ui-events";
import CodingDecisionInbox, { DECISIONS_ROUTE, readApprovalList, readApprovalSources, readClock, readDecisionList } from "./CodingDecisionInbox";
import { APP_GROUND } from "./coding-agent-ui";

/**
 * Approvals (TASK-3701): every action an agent waits on the owner for, in one
 * list — the Coding Agent's decision inbox (src/lib/coding-decisions.ts) and
 * the other agents' exec and e-mail approvals (src/lib/approvals-center.ts),
 * read together from GET /setup-api/coding-agent/decisions?approvals=1 and
 * drawn by the inbox itself (CodingDecisionInbox), so there is one inbox, not
 * two. The owner's alone (OWNER_ONLY_APP_IDS): the route hands the rows to
 * the owner's session only, and answers them for it only.
 *
 * Read on open, every APPROVALS_POLL_MS while the page is shown (never while
 * it is hidden — it reads again the moment it is shown), whenever an entry of
 * the inbox moves (notifyCodingDecisionChanged), and after every answer. The
 * desktop's count on the icon (`useApprovalsCount`, `ApprovalsBadge`) keeps
 * the same beat.
 */

export const APPROVALS_POLL_MS = 30_000;

interface ApprovalsView {
  decisions: DecisionEntry[];
  /** Null when the route sent none: not the owner's session. */
  approvals: ApprovalRow[] | null;
  approvalsFailed: ApprovalSource[];
}

/** One read of the inbox with the approvals, or null when it failed. Never throws. */
async function readApprovalsView(status: "open" | "all"): Promise<ApprovalsView | null> {
  try {
    const res = await fetch(`${DECISIONS_ROUTE}?status=${status}&approvals=1`, { cache: "no-store" });
    if (!res.ok) return null;
    const data = await res.json().catch(() => null) as { decisions?: unknown; approvals?: unknown; approvalsFailed?: unknown } | null;
    if (!data || !Array.isArray(data.decisions)) return null;
    return {
      decisions: readDecisionList(data.decisions),
      approvals: Array.isArray(data.approvals) ? readApprovalList(data.approvals) : null,
      approvalsFailed: readApprovalSources(data.approvalsFailed),
    };
  } catch {
    return null;
  }
}

/** `read` now, every APPROVALS_POLL_MS while the page is shown, on its showing again, and when the inbox moves. */
function useApprovalsBeat(read: () => Promise<void>, enabled: boolean): void {
  useEffect(() => {
    if (!enabled) return;
    let timer: ReturnType<typeof setInterval> | null = null;
    const hidden = () => document.visibilityState === "hidden";
    const stop = () => {
      if (timer) clearInterval(timer);
      timer = null;
    };
    const start = () => {
      void read();
      if (!timer) timer = setInterval(() => { if (!hidden()) void read(); }, APPROVALS_POLL_MS);
    };
    const onVisibility = () => (hidden() ? stop() : start());
    if (!hidden()) start();
    document.addEventListener("visibilitychange", onVisibility);
    const off = onCodingDecisionChanged(() => { void read(); });
    return () => {
      stop();
      off();
      document.removeEventListener("visibilitychange", onVisibility);
    };
  }, [read, enabled]);
}

/**
 * How many things wait on the owner — the open entries and the approvals — for
 * the desktop's icon, on the app's own beat. 0 while `enabled` is false; a
 * read that fails keeps the last count rather than dropping it to nothing, and
 * a source that could not be read keeps its own.
 */
export function useApprovalsCount(enabled: boolean): number {
  const [count, setCount] = useState(0);
  // Reads overlap (the poll, an answer's refresh): a read older than the last
  // one that landed must not put its stale count back.
  const issued = useRef(0);
  const landed = useRef(0);
  const bySource = useRef<Partial<Record<ApprovalSource, number>>>({});
  const read = useCallback(async () => {
    const mine = ++issued.current;
    const view = await readApprovalsView("open");
    if (!view || mine < landed.current) return;
    landed.current = mine;
    let waiting = view.decisions.filter((d) => d.status === "open").length;
    for (const source of APPROVAL_SOURCES) {
      if (!view.approvalsFailed.includes(source)) bySource.current[source] = (view.approvals ?? []).filter((row) => row.source === source).length;
      waiting += bySource.current[source] ?? 0;
    }
    setCount(waiting);
  }, []);
  useApprovalsBeat(read, enabled);
  return enabled ? count : 0;
}

/** The count on the Approvals icon: hidden at 0, the number in its label. */
export function ApprovalsBadge({ count }: { count: number }) {
  const { t } = useT();
  if (count <= 0) return null;
  return (
    <span
      data-testid="desktop-approvals-badge"
      role="status"
      aria-label={t("codingAgent.approvals.badge", { count })}
      className="pointer-events-none absolute -top-1.5 -right-1.5 min-w-[20px] h-5 px-1.5 rounded-full bg-red-500 text-white text-[11px] font-bold leading-5 text-center shadow-md ring-2 ring-black/30"
    >
      {count > 99 ? "99+" : count}
    </span>
  );
}

export default function ApprovalsApp() {
  const { t } = useT();
  const [view, setView] = useState<ApprovalsView>({ decisions: [], approvals: null, approvalsFailed: [] });
  const [readAt, setReadAt] = useState(0);
  const [readState, setReadState] = useState<"pending" | "ok" | "failed">("pending");
  // Reads applied in the order they were ISSUED: an older read landing after a
  // newer one's list never puts its older list back.
  const reads = useRef({ issued: 0, applied: 0 });

  const read = useCallback(async () => {
    const seq = ++reads.current.issued;
    const issuedAt = readClock();
    const stale = () => seq < reads.current.applied;
    const next = await readApprovalsView("all");
    if (stale()) return;
    if (!next) { setReadState("failed"); return; }
    reads.current.applied = seq;
    setView((prev) => (samePlainData(prev, next) ? prev : next));
    setReadAt(issuedAt);
    setReadState("ok");
  }, []);

  useApprovalsBeat(read, true);

  return (
    <div className={`h-full flex flex-col overflow-y-auto ${APP_GROUND} text-white @container`} data-testid="approvals-app">
      <div className="mx-auto w-full max-w-3xl px-3 py-4 @md:px-5 flex-1 flex flex-col gap-3 min-w-0">
        <header className="flex items-start gap-3 min-w-0">
          <span className="material-symbols-rounded text-[var(--coral-bright)] shrink-0" aria-hidden="true" style={{ fontSize: 24 }}>approval</span>
          <div className="min-w-0">
            <h2 className="text-base font-semibold text-[var(--text-primary)]">{t("app.approvals")}</h2>
            <p className="text-xs text-[var(--text-muted)]">{t("codingAgent.approvals.subtitle")}</p>
          </div>
        </header>
        <CodingDecisionInbox
          decisions={view.decisions}
          readState={readState}
          onRetry={() => { void read(); }}
          onAnswered={(entry) => {
            setView((prev) => ({ ...prev, decisions: prev.decisions.map((d) => (d.id === entry.id ? entry : d)) }));
            notifyCodingDecisionChanged();
          }}
          approvals={view.approvals ?? undefined}
          approvalsFailed={view.approvalsFailed}
          approvalsReadAt={readAt}
          onApprovalAnswered={() => notifyCodingDecisionChanged()}
          onOpenRun={(runId) => dispatchOpenCodingRun(runId)}
          onOpenTeam={(teamId) => dispatchOpenCodingTeam(teamId)}
          onOpenProject={(projectId) => dispatchOpenApp("coding", { meta: { projectId } })}
        />
      </div>
    </div>
  );
}
