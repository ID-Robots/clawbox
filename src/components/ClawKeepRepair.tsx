"use client";

import { useCallback, useEffect, useRef, useState } from "react";

import { refreshClawkeepStatus } from "@/hooks/useClawkeepShieldStatus";
import { useT } from "@/lib/i18n";
import type { RepairReport, RepairStep } from "@/lib/gateway-repair";
import { timeAgo } from "./clawkeep-ui";
import { Button, Note, Pad, Row, Section, Status } from "./kit";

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
export function useRepair() {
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

  return { status, error, pressed, press };
}

export default function ClawKeepRepair() {
  return <RepairView repair={useRepair()} />;
}

export function RepairView({ repair: { status, error, pressed, press } }: { repair: ReturnType<typeof useRepair> }) {
  const { t } = useT();
  if (!status?.repairAvailable) return null;
  const repairing = status.repairRunning;
  const report = status.lastRepair ?? null;
  const health = (ok: boolean) => (ok ? t("clawkeep.repair.healthy") : t("clawkeep.repair.unhealthy"));
  return (
    <div className="k-form" data-testid="clawkeep-repair-card">
      {error && <Note tone="bad">{error}</Note>}
      <Section testId="clawkeep-repair">
        <Row icon="build" wrap label={t("clawkeep.repair.intro")}>
          <Button busy={repairing} disabled={repairing || pressed} onClick={() => { void press(); }} testId="clawkeep-repair-now">{repairing ? t("clawkeep.repair.repairing") : t("clawkeep.repair.now")}</Button>
        </Row>
        {report && (
          <Pad testId="clawkeep-repair-report">
            <p><strong>{t("ck.repair.last")}</strong> · {timeAgo(report.atMs, t)}</p>
            <p className="k-small">{t("clawkeep.repair.health", { before: health(report.healthyBefore), after: health(report.healthyAfter) })}</p>
            {report.steps.length === 0 ? (
              <p className="k-small">{t(report.note === "restart_in_flight" ? "clawkeep.repair.deferred" : "clawkeep.repair.notNeeded")}</p>
            ) : (
              <ol className="k-form">
                {report.steps.map((s) => (
                  <li key={s.id} className="k-split" data-testid={`clawkeep-repair-step-${s.id}`}>
                    <span>{t(STEP_KEY[s.id])}</span><Status tone={s.status === "failed" ? "bad" : s.status === "ok" ? "good" : undefined}>{t(STEP_STATUS_KEY[s.status])}</Status>
                  </li>
                ))}
              </ol>
            )}
          </Pad>
        )}
      </Section>
    </div>
  );
}
