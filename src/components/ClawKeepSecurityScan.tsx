"use client";

import { useCallback, useEffect, useRef, useState } from "react";

import { refreshClawkeepStatus } from "@/hooks/useClawkeepShieldStatus";
import { useT } from "@/lib/i18n";
import type { RepairReport, RepairStep } from "@/lib/gateway-repair";
import type { SecurityScanResult, SecurityScanStatus } from "@/lib/security-scan";
import { formatBytes, timeAgo } from "./clawkeep-ui";
import { Button, Fold, Note, Pad, Row, Section, Status, Switch, type Tone } from "./kit";

const SCAN_URL = "/setup-api/clawkeep/security-scan";
/** While a scan or a repair runs, how often the card asks how it is going. */
const RUNNING_POLL_MS = 3_000;
const IDLE_POLL_MS = 30_000;

const RISK_TONE = { ok: "good", warning: "warn", attention: "bad" } as const;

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
 * What the box knows of its security scan and its last repair (TASK-3301).
 * Asks on mount, after a press, every 3 s while something runs and every 30 s
 * otherwise (a scan the timer or another tab started, a first look that
 * failed); the desktop's corner spinner reads the ClawKeep status poll instead.
 */
export function useSecurityScan() {
  const { t } = useT();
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

  return { status, error, pressed, press, toggleAutoFix, toggleAiReview };
}
export type SecurityScan = ReturnType<typeof useSecurityScan>;

/** The scan, "Fix by itself", who reads the findings, and, on OpenClaw, "Repair now". */
export default function ClawKeepSecurityScan({ scanOn = true }: { scanOn?: boolean }) {
  return <SecurityScanView scan={useSecurityScan()} scanOn={scanOn} />;
}

export function SecurityScanView({ scan, scanOn = true }: { scan: SecurityScan; scanOn?: boolean }) {
  const { t, locale } = useT();
  const { status, error, pressed } = scan;
  const running = !!status?.running;
  const repairing = !!status?.repairRunning;
  const last = status?.last ?? null;
  const trouble = error && <Note tone="bad">{error}</Note>;
  const repair = (
    <RepairSection available={!!status?.repairAvailable} repairing={repairing} disabled={!status || repairing || pressed !== null} report={status?.lastRepair ?? null} onRepair={() => { void scan.press("repair"); }} />
  );

  // The scan is an experiment (TASK-3477); "Repair now", its progress and its
  // last report are not, so with the switch off they are all that is drawn.
  if (!scanOn) {
    if (!status?.repairAvailable) return null;
    return <div className="k-form" data-testid="clawkeep-repair-card">{trouble}{repair}</div>;
  }

  return (
    <div className="k-stack" data-testid="clawkeep-security-scan">
      <Section>
        <Row icon="security" wrap label={t("clawkeep.securityScan.title")} help={last ? t("clawkeep.securityScan.lastRun", { ago: timeAgo(last.finishedAtMs, t) }) : running ? t("clawkeep.securityScan.running") : t("clawkeep.securityScan.none")}>
          <Button kind="main" busy={running} disabled={!status || running || pressed !== null} onClick={() => { void scan.press("scan"); }} testId="clawkeep-security-scan-now">{running ? t("clawkeep.securityScan.scanning") : t("clawkeep.securityScan.scanNow")}</Button>
        </Row>
      </Section>
      {trouble}
      {last && <ScanResult result={last} locale={locale} />}
      <Section title={t("ck.care.how")} about={t("clawkeep.securityScan.intro")}>
        <Row label={t("clawkeep.securityScan.autoFix")} help={t("clawkeep.securityScan.autoFixHint")}>
          <Switch on={!!status?.autoFix} disabled={!status} label={t("clawkeep.securityScan.autoFix")} onChange={(on) => { void scan.toggleAutoFix(on); }} testId="clawkeep-security-autofix" />
        </Row>
        <Row label={t("clawkeep.securityScan.aiReview")} help={<span data-testid="clawkeep-security-ai-review-hint">{status?.aiReview && status.aiReviewer ? t("clawkeep.securityScan.aiReviewBy", { ai: t(AI_REVIEWER_KEY[status.aiReviewer]) }) : t("clawkeep.securityScan.aiReviewOff")}</span>}>
          <Switch on={!!status?.aiReview} disabled={!status} label={t("clawkeep.securityScan.aiReview")} onChange={(on) => { void scan.toggleAiReview(on); }} testId="clawkeep-security-ai-review" />
        </Row>
      </Section>
      {repair}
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
  const { updates } = result.facts;
  const { fixes, failures, status: fixing } = result.autoFix;
  const found: { id: string; says: string; tone?: Tone; testId?: string }[] = [
    { id: "updates", says: updates.checked ? t("clawkeep.securityScan.updates", { total: updates.total, security: updates.security }) : t("clawkeep.securityScan.updatesUnchecked"), tone: !updates.checked ? undefined : updates.security > 0 ? "warn" : "good" },
    ...(result.facts.portsChecked ? [{ id: "ports", says: t("clawkeep.securityScan.ports", { exposed, total: result.facts.ports.length }) }] : []),
    { id: "firewall", says: firewallOn ? t("clawkeep.securityScan.firewallOn") : firewallUnknown ? t("clawkeep.securityScan.firewallUnknown") : t("clawkeep.securityScan.firewallOff"), tone: firewallOn ? "good" : firewallUnknown ? undefined : "warn" },
    { id: "freed", says: t("clawkeep.securityScan.freed", { size: formatBytes(result.cleanup.freedBytes, locale), count: result.cleanup.fileCount }), testId: "clawkeep-security-scan-freed" },
    ...(result.gateway.available ? [{ id: "gateway", says: result.gateway.stuck ? t("clawkeep.securityScan.gatewayStuck") : t("clawkeep.securityScan.gatewayOk"), tone: result.gateway.stuck ? "bad" as const : "good" as const, testId: "clawkeep-security-scan-gateway" }] : []),
  ];
  return (
    <div className="k-stack" data-testid="clawkeep-security-scan-result">
      {result.review ? (
        <Note tone={RISK_TONE[result.review.risk]} live={false} testId="clawkeep-security-scan-review">
          <p><strong data-testid="clawkeep-security-scan-risk">{t(RISK_KEY[result.review.risk])}</strong></p>
          <p>{result.review.summary}</p>
          {result.review.cause && <p>{t("clawkeep.securityScan.cause", { cause: result.review.cause })}</p>}
          {result.review.recommendations.length > 0 && <ul className="k-list">{result.review.recommendations.map((r) => <li key={r}>{r}</li>)}</ul>}
        </Note>
      ) : result.reviewUnavailable === "off" ? null : (
        <p className="k-small" data-testid="clawkeep-security-scan-review-unavailable">{t("clawkeep.securityScan.aiUnavailable")}</p>
      )}
      <Section title={t("ck.care.last")}>
        {found.map((one) => <div key={one.id} className="k-row" data-testid={one.testId}><span className="k-row-text">{one.tone ? <Status tone={one.tone}><span className="k-plain">{one.says}</span></Status> : <Status><span className="k-plain">{one.says}</span></Status>}</span></div>)}
        {fixing !== "off" && (
          <div data-testid="clawkeep-security-scan-fixed">
            {fixes.length > 0 ? (
              // Folded: a box far behind can take hundreds in one go.
              <Fold plain title={t("clawkeep.securityScan.fixed", { count: fixes.length })}><Pad><ul className="k-log">{fixes.map((f) => <li key={f.package}>{f.package}: {f.from} → {f.to}</li>)}</ul></Pad></Fold>
            ) : <Row label={t("clawkeep.securityScan.fixed", { count: 0 })} />}
            {(fixing === "busy" || failures.length > 0) && (
              <Pad>
                {fixing === "busy" && <p className="k-small">{t("clawkeep.securityScan.fixBusy")}</p>}
                {failures.map((f) => <Status key={f} tone="warn">{f}</Status>)}
              </Pad>
            )}
          </div>
        )}
        {result.gateway.logs.length > 0 && <Fold plain title={t("clawkeep.securityScan.logs", { count: result.gateway.logs.length })}><Pad><pre className="k-log">{result.gateway.logs.join("\n")}</pre></Pad></Fold>}
      </Section>
    </div>
  );
}

function RepairSection({ available, repairing, disabled, report, onRepair }: { available: boolean; repairing: boolean; disabled: boolean; report: RepairReport | null; onRepair: () => void }) {
  const { t } = useT();
  if (!available) return <p className="k-small" data-testid="clawkeep-repair-unavailable">{t("clawkeep.securityScan.repairUnavailable")}</p>;
  const health = (ok: boolean) => (ok ? t("clawkeep.securityScan.healthy") : t("clawkeep.securityScan.unhealthy"));
  return (
    <Section title={t("ck.repair.title")} testId="clawkeep-repair">
      <Row icon="build" wrap label={t("clawkeep.securityScan.repairIntro")}>
        <Button busy={repairing} disabled={disabled} onClick={onRepair} testId="clawkeep-repair-now">{repairing ? t("clawkeep.securityScan.repairing") : t("clawkeep.securityScan.repairNow")}</Button>
      </Row>
      {report && (
        <Pad testId="clawkeep-repair-report">
          <p><strong>{t("ck.repair.last")}</strong> · {timeAgo(report.atMs, t)}</p>
          <p className="k-small">{t("clawkeep.securityScan.repairHealth", { before: health(report.healthyBefore), after: health(report.healthyAfter) })}</p>
          {report.steps.length === 0 ? (
            <p className="k-small">{t(report.note === "restart_in_flight" ? "clawkeep.securityScan.repairDeferred" : "clawkeep.securityScan.repairNotNeeded")}</p>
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
  );
}
