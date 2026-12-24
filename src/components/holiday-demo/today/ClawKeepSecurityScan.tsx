"use client";

import { useCallback, useEffect, useRef, useState } from "react";

import { refreshClawkeepStatus } from "@/hooks/useClawkeepShieldStatus";
import { useT } from "./words";
import type { RepairReport, RepairStep } from "@/lib/gateway-repair";
import type { SecurityScanResult, SecurityScanStatus } from "@/lib/security-scan";
import { BTN_PRIMARY, BTN_SECONDARY } from "@/components/coding-agent-ui";
import { CARD, formatBytes, timeAgo } from "@/components/clawkeep-ui";

const SCAN_URL = "/setup-api/clawkeep/security-scan";
/** While a scan or a repair runs, how often the card asks how it is going. */
const RUNNING_POLL_MS = 3_000;
const IDLE_POLL_MS = 30_000;

const RISK_STYLE = {
  ok: "border-emerald-500/30 bg-emerald-500/10 text-emerald-200",
  warning: "border-amber-500/30 bg-amber-500/10 text-amber-200",
  attention: "border-red-500/30 bg-red-500/10 text-red-200",
} as const;

const RISK_KEY = {
  ok: "clawkeep.securityScan.riskOk",
  warning: "clawkeep.securityScan.riskWarning",
  attention: "clawkeep.securityScan.riskAttention",
} as const;

const STEP_KEY: Record<RepairStep["id"], string> = {
  doctor: "clawkeep.securityScan.stepDoctor",
  restartGateway: "clawkeep.securityScan.stepRestartGateway",
  restartClawbox: "clawkeep.securityScan.stepRestartClawbox",
};

const AI_REVIEWER_KEY = {
  local: "clawkeep.securityScan.aiLocal",
  anthropic: "clawkeep.securityScan.aiAnthropic",
  "clawbox-ai": "clawkeep.securityScan.aiClawboxAi",
} as const;

const STEP_STATUS_KEY: Record<RepairStep["status"], string> = {
  ok: "clawkeep.securityScan.stepOk",
  failed: "clawkeep.securityScan.stepFailed",
  skipped: "clawkeep.securityScan.stepSkipped",
};

/**
 * ClawKeep → Security scan (TASK-3301): the last result, "Scan now", "Enable
 * auto fixes" and, on OpenClaw, "Repair now". Asks on mount, after a press,
 * every 3 s while something runs and every 30 s otherwise (a scan the timer or
 * another tab started, a first look that failed); the desktop's corner
 * spinner reads the ClawKeep status poll instead.
 */
export default function ClawKeepSecurityScan({ scanOn = true }: { scanOn?: boolean }) {
  const { t, locale } = useT();
  const [status, setStatus] = useState<SecurityScanStatus | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [pressed, setPressed] = useState<"scan" | "repair" | null>(null);
  const timer = useRef<number | undefined>(undefined);
  const alive = useRef(true);
  /** Whether the last answer said something runs: a failed look keeps polling then. */
  const busy = useRef(false);

  const load = useCallback(async () => {
    window.clearTimeout(timer.current);
    try {
      const res = await fetch(SCAN_URL, { cache: "no-store" });
      if (!res.ok) throw new Error(String(res.status));
      const next = (await res.json()) as SecurityScanStatus;
      if (!alive.current) return;
      setStatus(next);
      busy.current = next.running || next.repairRunning;
    } catch {
      // Leave what is shown and ask again: a web server restarting under the
      // card must not leave it on "Scanning…", or a first look on nothing, for good.
    }
    if (alive.current) timer.current = window.setTimeout(() => { void load(); }, busy.current ? RUNNING_POLL_MS : IDLE_POLL_MS);
  }, []);

  useEffect(() => {
    alive.current = true;
    void load();
    return () => {
      alive.current = false;
      window.clearTimeout(timer.current);
    };
  }, [load]);

  const press = async (action: "scan" | "repair") => {
    if (pressed) return;
    setPressed(action);
    setError(null);
    try {
      const res = await fetch(SCAN_URL, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ action }),
      });
      if (!res.ok) throw new Error(String(res.status));
      // The shelf's spinner reads the ClawKeep status: tell it now, not in 5 s.
      void refreshClawkeepStatus();
    } catch {
      setError(t("clawkeep.securityScan.startFailed"));
    } finally {
      setPressed(null);
      await load();
    }
  };

  const toggleAutoFix = async (on: boolean) => {
    setError(null);
    try {
      const res = await fetch(SCAN_URL, {
        method: "PUT",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ autoFix: on }),
      });
      if (!res.ok) throw new Error(String(res.status));
      setStatus((prev) => (prev ? { ...prev, autoFix: on } : prev));
    } catch {
      setError(t("clawkeep.securityScan.saveFailed"));
    }
  };

  const toggleAiReview = async (on: boolean) => {
    setError(null);
    try {
      const res = await fetch(SCAN_URL, {
        method: "PUT",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ aiReview: on }),
      });
      if (!res.ok) throw new Error(String(res.status));
      setStatus((prev) => (prev ? { ...prev, aiReview: on } : prev));
      // Who reads the findings comes with the status.
      await load();
    } catch {
      setError(t("clawkeep.securityScan.saveFailed"));
    }
  };

  const running = !!status?.running;
  const repairing = !!status?.repairRunning;
  const last = status?.last ?? null;

  // The scan is an experiment (TASK-3477); "Repair now", its progress and its
  // last report are not, so with the switch off they are all this card draws.
  if (!scanOn) {
    if (!status?.repairAvailable) return null;
    return (
      <div className={`${CARD} space-y-3`} data-testid="clawkeep-repair-card">
        {error && <p className="text-sm text-red-300" role="alert">{error}</p>}
        <RepairSection
          available
          repairing={repairing}
          disabled={repairing || pressed !== null}
          report={status.lastRepair ?? null}
          onRepair={() => { void press("repair"); }}
          first
        />
      </div>
    );
  }

  return (
    <div className={`${CARD} space-y-3`} data-testid="clawkeep-security-scan">
      <div className="flex items-start justify-between gap-3">
        <div className="min-w-0">
          <h2 className="flex items-center gap-2 text-sm font-semibold">
            <span className="material-symbols-rounded" style={{ fontSize: 18 }} aria-hidden="true">security</span>
            {t("clawkeep.securityScan.title")}
          </h2>
          <p className="mt-1 text-xs text-[var(--text-muted)] leading-relaxed">{t("clawkeep.securityScan.intro")}</p>
        </div>
        <button
          type="button"
          className={`${BTN_PRIMARY} shrink-0`}
          disabled={!status || running || pressed !== null}
          onClick={() => { void press("scan"); }}
          data-testid="clawkeep-security-scan-now"
        >
          {running ? t("clawkeep.securityScan.scanning") : t("clawkeep.securityScan.scanNow")}
        </button>
      </div>

      <label className="flex items-start gap-2 text-sm cursor-pointer">
        <input
          type="checkbox"
          className="mt-0.5"
          checked={!!status?.autoFix}
          disabled={!status}
          onChange={(e) => { void toggleAutoFix(e.target.checked); }}
          data-testid="clawkeep-security-autofix"
        />
        <span>
          {t("clawkeep.securityScan.autoFix")}
          <span className="block text-xs text-[var(--text-muted)] leading-relaxed">{t("clawkeep.securityScan.autoFixHint")}</span>
        </span>
      </label>

      <label className="flex items-start gap-2 text-sm cursor-pointer">
        <input
          type="checkbox"
          className="mt-0.5"
          checked={!!status?.aiReview}
          disabled={!status}
          onChange={(e) => { void toggleAiReview(e.target.checked); }}
          data-testid="clawkeep-security-ai-review"
        />
        <span>
          {t("clawkeep.securityScan.aiReview")}
          <span className="block text-xs text-[var(--text-muted)] leading-relaxed" data-testid="clawkeep-security-ai-review-hint">
            {status?.aiReview && status.aiReviewer
              ? t("clawkeep.securityScan.aiReviewBy", { ai: t(AI_REVIEWER_KEY[status.aiReviewer]) })
              : t("clawkeep.securityScan.aiReviewOff")}
          </span>
        </span>
      </label>

      {error && <p className="text-sm text-red-300" role="alert">{error}</p>}

      {!last ? (
        <p className="text-sm text-[var(--text-muted)]">{running ? t("clawkeep.securityScan.running") : t("clawkeep.securityScan.none")}</p>
      ) : (
        <ScanResult result={last} locale={locale} />
      )}

      <RepairSection
        available={!!status?.repairAvailable}
        repairing={repairing}
        disabled={!status || repairing || pressed !== null}
        report={status?.lastRepair ?? null}
        onRepair={() => { void press("repair"); }}
      />
    </div>
  );
}

function ScanResult({ result, locale }: { result: SecurityScanResult; locale: string }) {
  const { t } = useT();
  const exposed = result.facts.ports.filter((p) => !p.loopback).length;
  const fw = result.facts.firewall;
  const firewallOn = fw.ufw.active === true || fw.nftables.active === true || fw.iptables.active === true;
  // ufw and nftables answer null only when their state could not be read; iptables' null is "inactive".
  const firewallUnknown = !firewallOn && (fw.ufw.active === null || fw.nftables.active === null);
  return (
    <div className="space-y-2 text-sm" data-testid="clawkeep-security-scan-result">
      <p className="text-xs text-[var(--text-muted)]">{t("clawkeep.securityScan.lastRun", { ago: timeAgo(result.finishedAtMs, t) })}</p>
      {result.review ? (
        <div className={`rounded-md border p-3 space-y-2 ${RISK_STYLE[result.review.risk]}`} data-testid="clawkeep-security-scan-review">
          <p className="font-semibold" data-testid="clawkeep-security-scan-risk">
            {t(RISK_KEY[result.review.risk])}
          </p>
          <p className="leading-relaxed">{result.review.summary}</p>
          {result.review.cause && <p className="leading-relaxed">{t("clawkeep.securityScan.cause", { cause: result.review.cause })}</p>}
          {result.review.recommendations.length > 0 && (
            <ul className="list-disc pl-5 space-y-1">
              {result.review.recommendations.map((r) => <li key={r}>{r}</li>)}
            </ul>
          )}
        </div>
      ) : result.reviewUnavailable === "off" ? null : (
        <p className="text-[var(--text-muted)]" data-testid="clawkeep-security-scan-review-unavailable">{t("clawkeep.securityScan.aiUnavailable")}</p>
      )}
      <ul className="space-y-1 text-xs text-[var(--text-secondary,inherit)]">
        <li>
          {result.facts.updates.checked
            ? t("clawkeep.securityScan.updates", { total: result.facts.updates.total, security: result.facts.updates.security })
            : t("clawkeep.securityScan.updatesUnchecked")}
        </li>
        {result.facts.portsChecked && <li>{t("clawkeep.securityScan.ports", { exposed, total: result.facts.ports.length })}</li>}
        <li>{firewallOn ? t("clawkeep.securityScan.firewallOn") : firewallUnknown ? t("clawkeep.securityScan.firewallUnknown") : t("clawkeep.securityScan.firewallOff")}</li>
        <li data-testid="clawkeep-security-scan-freed">
          {t("clawkeep.securityScan.freed", { size: formatBytes(result.cleanup.freedBytes, locale), count: result.cleanup.fileCount })}
        </li>
        {result.autoFix.status !== "off" && (
          <li data-testid="clawkeep-security-scan-fixed">
            {result.autoFix.fixes.length > 0 ? (
              // Folded: a box far behind can take hundreds in one go.
              <details>
                <summary className="cursor-pointer">{t("clawkeep.securityScan.fixed", { count: result.autoFix.fixes.length })}</summary>
                <ul className="mt-1 max-h-48 overflow-auto pl-4 space-y-0.5 font-mono">
                  {result.autoFix.fixes.map((f) => <li key={f.package}>{f.package}: {f.from} → {f.to}</li>)}
                </ul>
              </details>
            ) : (
              t("clawkeep.securityScan.fixed", { count: 0 })
            )}
            {result.autoFix.status === "busy" && ` — ${t("clawkeep.securityScan.fixBusy")}`}
            {result.autoFix.failures.map((f) => <span key={f} className="block text-amber-300">{f}</span>)}
          </li>
        )}
        {result.gateway.available && (
          <li data-testid="clawkeep-security-scan-gateway">
            {result.gateway.stuck ? t("clawkeep.securityScan.gatewayStuck") : t("clawkeep.securityScan.gatewayOk")}
          </li>
        )}
      </ul>
      {result.gateway.logs.length > 0 && (
        <details className="text-xs">
          <summary className="cursor-pointer text-[var(--text-muted)]">{t("clawkeep.securityScan.logs", { count: result.gateway.logs.length })}</summary>
          <pre className="mt-1 max-h-48 overflow-auto whitespace-pre-wrap break-all font-mono opacity-80">{result.gateway.logs.join("\n")}</pre>
        </details>
      )}
    </div>
  );
}

function RepairSection({
  available,
  repairing,
  disabled,
  report,
  onRepair,
  first = false,
}: {
  available: boolean;
  repairing: boolean;
  disabled: boolean;
  report: RepairReport | null;
  onRepair: () => void;
  /** The card's only section (the scan switched off): no rule above it. */
  first?: boolean;
}) {
  const { t } = useT();
  if (!available) {
    return <p className="text-xs text-[var(--text-muted)]" data-testid="clawkeep-repair-unavailable">{t("clawkeep.securityScan.repairUnavailable")}</p>;
  }
  const health = (ok: boolean) => (ok ? t("clawkeep.securityScan.healthy") : t("clawkeep.securityScan.unhealthy"));
  return (
    <div className={`space-y-2 text-sm ${first ? "" : "border-t border-white/10 pt-3"}`} data-testid="clawkeep-repair">
      <div className="flex items-center justify-between gap-3">
        <span className="text-xs text-[var(--text-muted)]">{t("clawkeep.securityScan.repairIntro")}</span>
        <button type="button" className={`${BTN_SECONDARY} shrink-0`} disabled={disabled} onClick={onRepair} data-testid="clawkeep-repair-now">
          {repairing ? t("clawkeep.securityScan.repairing") : t("clawkeep.securityScan.repairNow")}
        </button>
      </div>
      {report && (
        <div className="text-xs space-y-1" data-testid="clawkeep-repair-report">
          <p>
            {t("clawkeep.securityScan.repairHealth", { before: health(report.healthyBefore), after: health(report.healthyAfter) })}
            {" · "}
            {timeAgo(report.atMs, t)}
          </p>
          {report.steps.length === 0 ? (
            <p className="text-[var(--text-muted)]">
              {t(report.note === "restart_in_flight" ? "clawkeep.securityScan.repairDeferred" : "clawkeep.securityScan.repairNotNeeded")}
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
