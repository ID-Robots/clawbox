"use client";

import { useEffect, useRef, useState } from "react";

import { useT } from "@/lib/i18n";
import { Button, Check, Note, Pad, Row, Section, Status, Switch } from "./kit";

// The scheduled-job alerts' card in Settings → Harness (src/lib/job-alerts.ts,
// docs/design/scheduled-job-alerts.md): the owner's switch — ON by default —,
// who of the bot's approved users gets the alerts on Telegram (the first five
// until the owner ticks someone), and what the last check found. The desktop notice and the Telegram message
// point here, and this is the one place that keeps saying which job is in
// trouble after the notice has gone.
//
// The route's shape is DECLARED HERE rather than imported from the server
// module, for the reason BackgroundJobsPanel gives: that module reads the
// config and the harness stores, and a type import is still an edge into a
// server-only graph for the bundler.

type JobProblem = "stopped" | "failing" | "skipping" | "overdue";

interface JobAlertsProblem {
  id: string;
  name: string;
  problem: JobProblem;
  count: number;
  since: number;
  error: string | null;
}

interface JobAlertsStatus {
  enabled: boolean;
  off: "env" | "pref" | null;
  runtime: string | null;
  reachable: boolean;
  checkedAt: number;
  watched: number;
  problems: JobAlertsProblem[];
}

/** Who is told on Telegram (the route's `recipients`): the bot's approved users and the owner's pick. */
interface RecipientUser {
  id: string;
  name?: string;
}

interface JobAlertRecipients {
  picked: string[] | null;
  known: boolean;
  approved: RecipientUser[];
  effective: string[];
  defaultCount: number;
  maxPicked: number;
}

const PROBLEMS: ReadonlySet<string> = new Set(["stopped", "failing", "skipping", "overdue"]);

const isStringArray = (value: unknown): value is string[] =>
  Array.isArray(value) && value.every((v) => typeof v === "string");

// Checked on its own: a `recipients` this card cannot draw (an older server
// has none at all) leaves that part out and keeps the rest of the card.
function isRecipients(value: unknown): value is JobAlertRecipients {
  if (!value || typeof value !== "object") return false;
  const r = value as Record<string, unknown>;
  return (r.picked === null || isStringArray(r.picked))
    && typeof r.known === "boolean"
    && Array.isArray(r.approved)
    && r.approved.every((u) => {
      if (!u || typeof u !== "object") return false;
      const user = u as Record<string, unknown>;
      return typeof user.id === "string" && (user.name === undefined || typeof user.name === "string");
    })
    && isStringArray(r.effective)
    && typeof r.defaultCount === "number"
    && typeof r.maxPicked === "number";
}

function recipientsOf(body: unknown): JobAlertRecipients | null {
  const value = body && typeof body === "object" ? (body as { recipients?: unknown }).recipients : undefined;
  return isRecipients(value) ? value : null;
}

// Shape-checked down to the element: a body this card cannot draw (an older
// server, a proxy's error page, a mock answering `{}`) hides the card instead
// of throwing inside Settings, which takes the whole window down.
function isStatus(body: unknown): body is JobAlertsStatus {
  if (!body || typeof body !== "object") return false;
  const s = body as Record<string, unknown>;
  return typeof s.enabled === "boolean"
    && (s.off === null || s.off === "env" || s.off === "pref")
    && typeof s.reachable === "boolean"
    && typeof s.checkedAt === "number"
    && typeof s.watched === "number"
    && Array.isArray(s.problems)
    && s.problems.every(isProblem);
}

function isProblem(value: unknown): boolean {
  if (!value || typeof value !== "object") return false;
  const p = value as Record<string, unknown>;
  return typeof p.id === "string" && typeof p.name === "string"
    && typeof p.problem === "string" && PROBLEMS.has(p.problem)
    && typeof p.count === "number" && typeof p.since === "number"
    && (p.error === null || typeof p.error === "string");
}

function problemLabel(p: JobAlertsProblem, t: (key: string, params?: Record<string, string | number>) => string): string {
  switch (p.problem) {
    case "failing":
      return p.count > 1 ? t("jobAlerts.problem.failing", { count: p.count }) : t("jobAlerts.problem.failedOnce");
    case "skipping":
      return t("jobAlerts.problem.skipping", { count: p.count });
    case "overdue":
      return t("jobAlerts.problem.overdue");
    case "stopped":
      return t("jobAlerts.problem.stopped");
  }
}

function prefersReducedMotion(): boolean {
  return typeof window !== "undefined" && window.matchMedia?.("(prefers-reduced-motion: reduce)")?.matches === true;
}

/** How long after the first scroll the card is brought into view once more (see below). */
const SETTLE_SCROLL_MS = 600;

interface JobAlertsPanelProps {
  /**
   * Settings asks for the card: the job alert's notice was clicked
   * (`OPEN_JOB_ALERTS_SETTINGS`, focus `jobAlerts`). The card scrolls itself
   * into view once it has something to draw, then hands the ask back through
   * `onShown`, so coming back to Harness later lands at the top again.
   */
  show?: boolean;
  onShown?: () => void;
}

export default function JobAlertsPanel({ show = false, onShown }: JobAlertsPanelProps = {}) {
  const { t, locale } = useT();
  const [status, setStatus] = useState<JobAlertsStatus | null>(null);
  const [recipients, setRecipients] = useState<JobAlertRecipients | null>(null);
  const [busy, setBusy] = useState(false);
  const [failed, setFailed] = useState(false);
  const cardRef = useRef<HTMLDivElement | null>(null);
  const drawn = status !== null;

  // After the commit that drew the card, so there is a card to scroll to. Once
  // more a moment later: the panels above it read their own routes and can
  // still grow after this one has answered, pushing it back below the fold.
  // The second pass outlives the ask (handing it back re-renders with
  // `show` false), so its timer is cleared on unmount only.
  const settleTimer = useRef<ReturnType<typeof setTimeout> | null>(null);
  useEffect(() => () => {
    if (settleTimer.current) clearTimeout(settleTimer.current);
  }, []);
  useEffect(() => {
    if (!show || !drawn) return;
    // Guarded: jsdom ships an Element without it.
    const reveal = () => cardRef.current?.scrollIntoView?.({ block: "start", behavior: prefersReducedMotion() ? "auto" : "smooth" });
    reveal();
    if (settleTimer.current) clearTimeout(settleTimer.current);
    settleTimer.current = setTimeout(reveal, SETTLE_SCROLL_MS);
    onShown?.();
  }, [show, drawn, onShown]);

  useEffect(() => {
    let alive = true;
    (async () => {
      try {
        const r = await fetch("/setup-api/job-alerts", { cache: "no-store" });
        if (!r.ok || !alive) return;
        const body: unknown = await r.json();
        if (alive && isStatus(body)) {
          setStatus(body);
          setRecipients(recipientsOf(body));
        }
      } catch {
        // Nothing to draw: the card stays hidden.
      }
    })();
    return () => { alive = false; };
  }, []);

  /** The switch and the pick save the same way: the route answers the whole card. */
  async function save(change: { enabled: boolean } | { recipients: string[] | null }) {
    setBusy(true);
    setFailed(false);
    try {
      const r = await fetch("/setup-api/job-alerts", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(change),
      });
      const body: unknown = await r.json().catch(() => null);
      if (r.ok && (body as { ok?: unknown } | null)?.ok === true && isStatus(body)) {
        setStatus(body);
        setRecipients(recipientsOf(body));
      } else {
        setFailed(true);
      }
    } catch {
      setFailed(true);
    } finally {
      setBusy(false);
    }
  }

  // Ticked = who the next alert goes to on Telegram, so a box that never chose
  // shows the default's people ticked. A tick or an untick saves the ticked
  // approved users as the pick; a picked id that is no longer approved is not
  // drawn, and leaves the pick with the next save.
  function pick(id: string, on: boolean) {
    if (!recipients) return;
    const ticked = new Set(recipients.known ? recipients.effective : []);
    if (on) ticked.add(id);
    else ticked.delete(id);
    void save({ recipients: recipients.approved.map((u) => u.id).filter((x) => ticked.has(x)) });
  }

  if (!status) return null;

  const time = (ms: number) => new Date(ms).toLocaleTimeString(locale, { hour: "2-digit", minute: "2-digit" });
  // The environment's off is the operator's: the switch is drawn off and inert,
  // because flipping a preference it overrides would change nothing.
  const lockedOff = status.off === "env";

  // The Telegram part is drawn while the alerts are on and there is anyone to
  // pick — or a pick to undo: a saved one whose people are all gone, or one
  // that cannot be read.
  const approvedIds = new Set(recipients?.approved.map((u) => u.id) ?? []);
  const ticked = new Set(recipients?.known ? recipients.effective : []);
  const stale = recipients?.picked?.filter((id) => !approvedIds.has(id)).length ?? 0;
  const atLimit = recipients !== null && ticked.size >= recipients.maxPicked;
  const showRecipients = status.enabled && recipients !== null
    && (recipients.approved.length > 0 || !recipients.known || (recipients.picked?.length ?? 0) > 0);

  return (
    <div ref={cardRef} data-testid="settings-job-alerts">
      <Section title={t("jobAlerts.title")}>
        {status.enabled && status.problems.map((p) => (
          <div key={p.id} data-testid={`job-alerts-problem-${p.id}`}>
            <Row wrap label={p.name} help={t("jobAlerts.since", { time: time(p.since) })}><Status tone="warn">{problemLabel(p, t)}</Status></Row>
            {p.error && <p className="k-small k-mono" style={{ padding: "0 18px 12px" }}>{p.error}</p>}
          </div>
        ))}
        <Row label={t("jobAlerts.switch")} help={t("jobAlerts.helper")}>
          <Switch on={status.enabled} label={t("jobAlerts.switch")} busy={busy} disabled={lockedOff} testId="job-alerts-switch" onChange={(enabled) => void save({ enabled })} />
        </Row>
        {failed && <Pad><Note tone="bad" testId="job-alerts-failed">{t("jobAlerts.saveFailed")}</Note></Pad>}
        {showRecipients && recipients && (
          <div data-testid="job-alerts-recipients">
            <Row label={t("jobAlerts.recipients.title")} help={t("jobAlerts.recipients.helper")} />
            {recipients.approved.map((u) => {
              const on = ticked.has(u.id);
              return <Check key={u.id} on={on} disabled={busy || (!on && atLimit)} onChange={(next) => pick(u.id, next)} label={u.name ?? u.id} help={u.name ? u.id : undefined} testId={`job-alerts-recipient-${u.id}`} />;
            })}
            {(!recipients.known || recipients.picked === null || recipients.effective.length === 0 || stale > 0 || atLimit) && (
              <div className="k-pad k-small" data-testid="job-alerts-recipients-note">
                {!recipients.known ? <p>{t("jobAlerts.recipients.unreadable")}</p>
                  : recipients.picked === null ? <p>{t("jobAlerts.recipients.default", { count: recipients.defaultCount })}</p>
                    : recipients.effective.length === 0 ? <p>{t("jobAlerts.recipients.none")}</p> : null}
                {recipients.known && stale > 0 && <p>{t("jobAlerts.recipients.stale", { count: stale })}</p>}
                {recipients.known && atLimit && <p>{t("jobAlerts.recipients.limit", { count: recipients.maxPicked })}</p>}
              </div>
            )}
            {(recipients.picked !== null || !recipients.known) && <Pad><Button small disabled={busy} onClick={() => void save({ recipients: null })} testId="job-alerts-recipients-reset">{t("jobAlerts.recipients.reset")}</Button></Pad>}
          </div>
        )}
        <div className="k-pad k-small" data-testid="job-alerts-status">
          {!status.enabled ? <span>{t(lockedOff ? "jobAlerts.offByEnv" : "jobAlerts.off")}</span>
            : status.checkedAt === 0 ? <span>{t("jobAlerts.notChecked")}</span> : (
              <>
                {!status.reachable && <p style={{ color: "var(--k-warn)" }} data-testid="job-alerts-unreachable">{t("jobAlerts.unreachable")}</p>}
                {status.problems.length === 0 && <p>{status.watched === 0 ? t("jobAlerts.none") : status.watched === 1 ? t("jobAlerts.allGoodOne") : t("jobAlerts.allGood", { count: status.watched })}</p>}
                <p>{t("jobAlerts.checked", { time: time(status.checkedAt) })}</p>
              </>
            )}
        </div>
      </Section>
    </div>
  );
}
