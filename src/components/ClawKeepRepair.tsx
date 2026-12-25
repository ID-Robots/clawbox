"use client";

import { useCallback, useEffect, useRef, useState } from "react";

import { refreshClawkeepStatus } from "@/hooks/useClawkeepShieldStatus";
import { useT } from "@/lib/i18n";
import type { RepairReport, RepairStep } from "@/lib/gateway-repair";
import { BTN_SECONDARY } from "./coding-agent-ui";
import { CARD, timeAgo } from "./clawkeep-ui";

const REPAIR_URL = "/setup-api/clawkeep/repair";
/** While a repair runs, how often the card asks how it is going. */
const RUNNING_POLL_MS = 3_000;
const IDLE_POLL_MS = 30_000;

const STEP_KEY: Record<RepairStep["id"], string> = {
  doctor: "clawkeep.repair.stepDoctor",
  restartGateway: "clawkeep.repair.stepRestartGateway",
  restartClawbox: "clawkeep.repair.stepRestartClawbox",
};

const STEP_STATUS_KEY: Record<RepairStep["status"], string> = {
  ok: "clawkeep.repair.stepOk",
  failed: "clawkeep.repair.stepFailed",
  skipped: "clawkeep.repair.stepSkipped",
};

/** What GET /setup-api/clawkeep/repair answers. */
interface RepairStatus {
  repairRunning: boolean;
  /** "Repair now" is offered only where it can run: a box on OpenClaw. */
  repairAvailable: boolean;
  lastRepair: RepairReport | null;
}

/**
 * ClawKeep → "Repair now" (TASK-3301), on OpenClaw: if the assistant stops
 * answering, doctor and a restart bring it back; the card shows the progress
 * and the last report. Asks on mount, after a press, every 3 s while a repair
 * runs and every 30 s otherwise (a repair another tab started, a first look
 * that failed); the desktop's corner spinner reads the ClawKeep status poll
 * instead. A box that cannot repair (Hermes) draws nothing.
 */
export default function ClawKeepRepair() {
  const { t } = useT();
  const [status, setStatus] = useState<RepairStatus | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [pressed, setPressed] = useState(false);
  const timer = useRef<number | undefined>(undefined);
  const alive = useRef(true);
  /** Whether the last answer said a repair runs: a failed look keeps polling then. */
  const busy = useRef(false);
  /** The newest look: an older one that answers late says nothing and sets no timer. */
  const latest = useRef(0);

  const load = useCallback(async () => {
    window.clearTimeout(timer.current);
    const look = ++latest.current;
    try {
      const res = await fetch(REPAIR_URL, { cache: "no-store" });
      if (!res.ok) throw new Error(String(res.status));
      const next = (await res.json()) as RepairStatus;
      if (!alive.current || look !== latest.current) return;
      setStatus(next);
      busy.current = next.repairRunning;
    } catch {
      // Leave what is shown and ask again: a web server restarting under the
      // card must not leave it on "Repairing…", or a first look on nothing, for good.
    }
    if (alive.current && look === latest.current) timer.current = window.setTimeout(() => { void load(); }, busy.current ? RUNNING_POLL_MS : IDLE_POLL_MS);
  }, []);

  useEffect(() => {
    alive.current = true;
    void load();
    return () => {
      alive.current = false;
      window.clearTimeout(timer.current);
    };
  }, [load]);

  const press = async () => {
    if (pressed) return;
    setPressed(true);
    setError(null);
    try {
      const res = await fetch(REPAIR_URL, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ action: "repair" }),
      });
      if (!res.ok) {
        const refusal = (await res.json().catch(() => null)) as { code?: unknown } | null;
        setError(t(refusal?.code === "update_in_progress" ? "assistant.updateRunning" : "clawkeep.repair.startFailed"));
        return;
      }
      // The box took it: a repair runs until an answer says it is over.
      busy.current = true;
      setStatus((prev) => (prev ? { ...prev, repairRunning: true } : prev));
      // The shelf's spinner reads the ClawKeep status: tell it now, not in 5 s.
      void refreshClawkeepStatus();
    } catch {
      setError(t("clawkeep.repair.startFailed"));
    } finally {
      setPressed(false);
      await load();
    }
  };

  if (!status?.repairAvailable) return null;
  return (
    <div className={`${CARD} space-y-3`} data-testid="clawkeep-repair-card">
      {error && <p className="text-sm text-red-300" role="alert">{error}</p>}
      <RepairSection
        repairing={status.repairRunning}
        disabled={status.repairRunning || pressed}
        report={status.lastRepair ?? null}
        onRepair={() => { void press(); }}
      />
    </div>
  );
}

function RepairSection({
  repairing,
  disabled,
  report,
  onRepair,
}: {
  repairing: boolean;
  disabled: boolean;
  report: RepairReport | null;
  onRepair: () => void;
}) {
  const { t } = useT();
  const health = (ok: boolean) => (ok ? t("clawkeep.repair.healthy") : t("clawkeep.repair.unhealthy"));
  return (
    <div className="space-y-2 text-sm" data-testid="clawkeep-repair">
      <div className="flex items-center justify-between gap-3">
        <span className="text-xs text-[var(--text-muted)]">{t("clawkeep.repair.intro")}</span>
        <button type="button" className={`${BTN_SECONDARY} shrink-0`} disabled={disabled} onClick={onRepair} data-testid="clawkeep-repair-now">
          {repairing ? t("clawkeep.repair.repairing") : t("clawkeep.repair.now")}
        </button>
      </div>
      {report && (
        <div className="text-xs space-y-1" data-testid="clawkeep-repair-report">
          <p>
            {t("clawkeep.repair.health", { before: health(report.healthyBefore), after: health(report.healthyAfter) })}
            {" · "}
            {timeAgo(report.atMs, t)}
          </p>
          {report.steps.length === 0 ? (
            <p className="text-[var(--text-muted)]">
              {t(report.note === "restart_in_flight" ? "clawkeep.repair.deferred" : "clawkeep.repair.notNeeded")}
            </p>
          ) : (
            <ol className="list-decimal pl-5 space-y-0.5">
              {report.steps.map((s) => (
                <li key={s.id} data-testid={`clawkeep-repair-step-${s.id}`}>
                  {t(STEP_KEY[s.id])}: <span className={s.status === "failed" ? "text-red-300" : s.status === "ok" ? "text-emerald-300" : ""}>{t(STEP_STATUS_KEY[s.status])}</span>
                </li>
              ))}
            </ol>
          )}
        </div>
      )}
    </div>
  );
}
