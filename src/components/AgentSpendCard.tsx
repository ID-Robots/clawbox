"use client";

import { useCallback, useEffect, useRef, useState } from "react";
import { useOffScreen } from "@/lib/mobile-back";
import { useT } from "@/lib/i18n";
import { formatTokens, formatUsd, type AgentSpend, type SpendReport, type SpendRow, type SpendRuntime, type SpendTotals } from "@/lib/agent-spend";
import { Button, Icon, Note } from "./kit";
import { CAP_FIELDS, NO_CAPS, formatCapAmount, type AgentCaps, type CapCheck, type CapField } from "@/lib/agent-spend-caps";

/**
 * Settings → AI Providers: what each agent spent today and this month, per
 * model (TASK-3707). The owner's alone (SettingsApp draws it only for them,
 * and the route answers nobody else).
 *
 * Fed by `/setup-api/ai-models/spend`. Every figure is one the box measured:
 * an own-key model priced from the rate table, a local model free, and
 * "Not measured" wherever nothing on the box measures it — ClawBox AI credits
 * per agent, a model with no rate — never a zero or a guess in its place.
 *
 * Under each agent, its caps (TASK-3706), from `/setup-api/ai-models/spend-caps`:
 * daily and monthly, USD for own keys and credits for ClawBox AI, each with how
 * much of it is used. Saved per agent; an empty field is no cap.
 */

const POLL_MS = 60_000;

type SpendResponse = { available: true; report: SpendReport } | { available: false; reason: string };

/** The caps of one runtime: shown only under that runtime's spend. */
type CapsResponse = { runtime: SpendRuntime; caps: Record<string, AgentCaps>; checks: Record<string, CapCheck[]> };
/**
 * A save's answer, handed to the card with the runtime its editor showed;
 * false when it is not shown as that runtime's caps (see AgentSpendCard).
 */
type OnCapsSaved = (agentId: string, next: CapsResponse, editedOn: SpendRuntime, editorMounted: boolean, sent: number) => boolean;

/** Numbers each save as it is sent, so the card can tell an answer older than one it already applied. */
let savesSent = 0;

const RUNTIME_LABEL: Record<SpendRuntime, string> = { openclaw: "OpenClaw", hermes: "Hermes" };

const CAP_LABEL_KEY: Record<CapField, string> = {
  dailyUsd: "agentSpend.capDailyUsd",
  monthlyUsd: "agentSpend.capMonthlyUsd",
  dailyCredits: "agentSpend.capDailyCredits",
  monthlyCredits: "agentSpend.capMonthlyCredits",
};

type Translate = (key: string, params?: Record<string, string | number>) => string;

/** The money figure of one row: USD for an own-key model, free for a local one, else not measured. */
function rowFigure(row: SpendRow, t: Translate): string {
  if (row.kind === "local") return t("agentSpend.free");
  if (row.kind === "own-key" && row.usd !== null) return formatUsd(row.usd);
  if (row.kind === "clawai" && row.credits !== null) return t("agentSpend.credits", { count: row.credits });
  return t("agentSpend.notMeasured");
}

function RowCell({ row, t }: { row: SpendRow | undefined; t: Translate }) {
  if (!row) return <span className="k-small">{t("agentSpend.noCalls")}</span>;
  const tokens = row.input + row.output + row.cacheRead + row.cacheWrite;
  const measured = !(row.kind === "unknown" || (row.kind === "own-key" && row.usd === null) || (row.kind === "clawai" && row.credits === null));
  return (
    <>
      <span className={measured ? "k-row-label" : "k-small"} data-kind={row.kind}>{rowFigure(row, t)}</span>
      <span className="k-row-help">{t("agentSpend.tokens", { tokens: formatTokens(tokens), calls: row.calls })}</span>
      {row.unmeasured > 0 && <span className="k-row-help" style={{ color: "var(--k-warn)" }}>{t("agentSpend.unmeasured", { count: row.unmeasured })}</span>}
    </>
  );
}

function TotalCell({ totals, hasClawai, t }: { totals: SpendTotals; hasClawai: boolean; t: Translate }) {
  return (
    <>
      <span className="k-row-label"><b>{formatUsd(totals.usd)}</b>{!totals.usdComplete && <span className="k-small"> {t("agentSpend.plusNotMeasured")}</span>}</span>
      {hasClawai && !totals.creditsComplete && <span className="k-row-help">{t("agentSpend.creditsNotMeasured")}</span>}
    </>
  );
}

type Drafts = Record<CapField, string>;

const draftsOf = (caps: AgentCaps | undefined): Drafts =>
  Object.fromEntries(CAP_FIELDS.map((f) => [f, caps?.[f] != null ? String(caps[f]) : ""])) as Drafts;

/** What one set cap stands at now. */
function CapState({ check, t }: { check: CapCheck; t: Translate }) {
  if (!check.complete && check.used === 0) return <span className="k-help">{t("agentSpend.notMeasured")}</span>;
  return (
    <span className="k-help" style={check.reached ? { color: "var(--k-bad)" } : check.warn ? { color: "var(--k-warn)" } : undefined} data-tone={check.reached ? "bad" : check.warn ? "warn" : undefined} data-testid={`agent-spend-cap-state-${check.field}`}>
      {t("agentSpend.capUsed", { used: formatCapAmount(check.unit, check.used, t), cap: formatCapAmount(check.unit, check.cap, t), percent: check.percent })}
      {check.reached && ` · ${t("agentSpend.capReached")}`}
      {!check.complete && <span style={{ display: "block" }}>{t("agentSpend.capPartly")}</span>}
    </span>
  );
}

function CapsEditor({ agentId, runtime, caps, checks, onSaved, t }: {
  agentId: string;
  /** The runtime the card shows; a save answered for another one is an error. */
  runtime: SpendRuntime;
  caps: AgentCaps | undefined;
  checks: CapCheck[];
  onSaved: OnCapsSaved;
  t: Translate;
}) {
  const [drafts, setDrafts] = useState<Drafts>(() => draftsOf(caps));
  const [status, setStatus] = useState<{ kind: "idle" | "saving" | "saved" | "error"; text?: string }>({ kind: "idle" });
  const capsKey = JSON.stringify(caps ?? null);
  // False once this editor left the screen: a save it sent may end after a
  // switch away and back, under a new editor of the same runtime.
  const mounted = useRef(true);
  useEffect(() => {
    mounted.current = true;
    return () => {
      mounted.current = false;
    };
  }, []);
  useEffect(() => {
    setDrafts(draftsOf(caps));
    // Only when the saved caps change, never on a poll that brought the same ones.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [capsKey]);

  const save = async () => {
    const next: AgentCaps = { ...NO_CAPS };
    for (const f of CAP_FIELDS) {
      const raw = drafts[f].trim();
      if (!raw) continue;
      const n = Number(raw);
      if (!Number.isFinite(n) || n <= 0) {
        setStatus({ kind: "error", text: t("agentSpend.invalidCap") });
        return;
      }
      next[f] = n;
    }
    setStatus({ kind: "saving" });
    // What did not work is said in here: opened again when it was put away meanwhile.
    const fail = (text: string) => { setStatus({ kind: "error", text }); setOpen(true); };
    const sent = ++savesSent;
    try {
      const res = await fetch("/setup-api/ai-models/spend-caps", {
        method: "PUT",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ agentId, caps: next }),
      });
      const body = (await res.json().catch(() => ({}))) as Partial<CapsResponse> & { error?: string };
      if (!res.ok || !body.caps || !body.runtime) {
        fail(t("agentSpend.saveFailed", { error: body.error ?? String(res.status) }));
        return;
      }
      // The card checks it against the runtime shown when the save started AND
      // the one it shows now: the runtime may have changed while it ran.
      if (!onSaved(agentId, { runtime: body.runtime, caps: body.caps, checks: body.checks ?? {} }, runtime, mounted.current, sent)) {
        fail(t("agentSpend.runtimeMismatch", { saved: RUNTIME_LABEL[body.runtime] ?? body.runtime, shown: RUNTIME_LABEL[runtime] }));
        return;
      }
      setStatus({ kind: "saved", text: t("agentSpend.saved") });
    } catch (err) {
      fail(t("agentSpend.saveFailed", { error: err instanceof Error ? err.message : String(err) }));
    }
  };

  const [open, setOpen] = useState(() => CAP_FIELDS.some((f) => caps?.[f] != null));
  return (
    <div data-testid={`agent-spend-caps-${agentId}`}>
      <button type="button" className="k-btn" data-kind="quiet" data-small="" style={{ marginInlineStart: -10 }} aria-expanded={open} onClick={() => setOpen(!open)}>{t("agentSpend.capsTitle")}<Icon name={open ? "expand_less" : "expand_more"} /></button>
      <div className="set-stack" hidden={!open}>
        <p className="k-small">{t("agentSpend.capsHelper")} {t("agentSpend.capsCreditsUnmeasured")}</p>
        <div className="set-caps">
          {CAP_FIELDS.map((f) => {
            const check = checks.find((c) => c.field === f);
            return (
              <label key={f} className="k-field">
                <span className="k-field-label">{t(CAP_LABEL_KEY[f])}</span>
                <span className="k-box">
                  <input type="number" inputMode="decimal" min="0" step="any" name={`${agentId}-${f}`} data-testid={`agent-spend-cap-${f}`} value={drafts[f]} disabled={status.kind === "saving"}
                    onChange={(e) => { const value = e.target.value; setDrafts((d) => ({ ...d, [f]: value })); setStatus({ kind: "idle" }); }} />
                </span>
                {check && <CapState check={check} t={t} />}
              </label>
            );
          })}
        </div>
        <div className="k-btns">
          <Button small busy={status.kind === "saving"} onClick={() => void save()} testId={`agent-spend-caps-save-${agentId}`}>{t(status.kind === "saving" ? "agentSpend.saving" : "agentSpend.save")}</Button>
          {status.text && <span className="k-small" style={status.kind === "error" ? { color: "var(--k-bad)" } : undefined} role="status">{status.text}</span>}
        </div>
      </div>
    </div>
  );
}

const rowLabel = (r: SpendRow) => `${r.provider}/${r.model}`;
const rowId = (r: SpendRow) => `${rowLabel(r)}\u0000${r.baseUrl ?? ""}`;

function AgentBlock({ agent, runtime, caps, onCapsSaved, t }: {
  agent: AgentSpend;
  runtime: SpendRuntime;
  caps: CapsResponse | null;
  onCapsSaved: OnCapsSaved;
  t: Translate;
}) {
  const ids: string[] = [];
  const labels = new Map<string, string>();
  const today = new Map<string, SpendRow>();
  const month = new Map<string, SpendRow>();
  for (const r of agent.month.rows) {
    month.set(rowId(r), r);
    labels.set(rowId(r), rowLabel(r));
    if (!ids.includes(rowId(r))) ids.push(rowId(r));
  }
  for (const r of agent.today.rows) {
    today.set(rowId(r), r);
    labels.set(rowId(r), rowLabel(r));
    if (!ids.includes(rowId(r))) ids.push(rowId(r));
  }
  const hasClawai = [...agent.month.rows, ...agent.today.rows].some((r) => r.kind === "clawai" || r.kind === "unknown");
  return (
    <section className="k-pad" data-testid={`agent-spend-${agent.agentId}`}>
      <h4 className="k-sec-title">{agent.agentId}</h4>
      {ids.length === 0 ? <p className="k-small">{t("agentSpend.empty")}</p> : (
        <table className="set-table set-spend">
          <thead><tr><th>{t("agentSpend.colModel")}</th><th>{t("agentSpend.colToday")}</th><th>{t("agentSpend.colMonth")}</th></tr></thead>
          <tbody>
            {ids.map((id) => (
              <tr key={id} data-testid="agent-spend-row"><td>{labels.get(id)}</td><td><RowCell row={today.get(id)} t={t} /></td><td><RowCell row={month.get(id)} t={t} /></td></tr>
            ))}
            <tr data-testid="agent-spend-total">
              <td><b>{t("agentSpend.total")}</b></td>
              <td><TotalCell totals={agent.today.totals} hasClawai={hasClawai} t={t} /></td>
              <td><TotalCell totals={agent.month.totals} hasClawai={hasClawai} t={t} /></td>
            </tr>
          </tbody>
        </table>
      )}
      {/* Only the shown runtime's caps; a new runtime starts a fresh editor. */}
      {caps && caps.runtime === runtime && (
        <CapsEditor
          key={runtime}
          agentId={agent.agentId}
          runtime={runtime}
          caps={caps.caps[agent.agentId]}
          checks={caps.checks[agent.agentId] ?? []}
          onSaved={onCapsSaved}
          t={t}
        />
      )}
    </section>
  );
}

export default function AgentSpendCard() {
  const { t } = useT();
  const [response, setResponse] = useState<SpendResponse | null>(null);
  const [caps, setCaps] = useState<CapsResponse | null>(null);
  // Bumped by a save: a caps read started before it must not undo it.
  const capsGen = useRef(0);
  // The runtime the card shows now, for a save that ends after it changed.
  const shownRuntime = useRef<SpendRuntime | null>(null);
  // The runtime of the caps the card holds: an editor shows only while it is the shown runtime too.
  const capsRuntime = useRef<SpendRuntime | null>(null);
  // The latest-sent save whose answer the card applied: an earlier one's answer may predate it.
  const appliedSave = useRef(0);
  // A save that ended after the card moved to another runtime: its editor is gone, so the card says where it went.
  const [savedAfterSwitch, setSavedAfterSwitch] = useState<{ agentId: string; edited: SpendRuntime; saved: SpendRuntime; shown: SpendRuntime } | null>(null);

  const loadCaps = useCallback(() => {
    const gen = capsGen.current;
    fetch("/setup-api/ai-models/spend-caps", { cache: "no-store" })
      .then((res) => (res.ok ? (res.json() as Promise<Partial<CapsResponse>>) : null))
      .then((body) => {
        if (body && typeof body === "object" && body.caps && body.runtime && gen === capsGen.current) {
          capsRuntime.current = body.runtime;
          setCaps({ runtime: body.runtime, caps: body.caps, checks: body.checks ?? {} });
        }
      })
      .catch(() => {});
  }, []);
  const onCapsSaved = useCallback<OnCapsSaved>((agentId, next, editedOn, editorMounted, sent) => {
    const shown = shownRuntime.current;
    const held = capsRuntime.current;
    const editorOnScreen = editorMounted && shown === editedOn && held === editedOn;
    // Every save outdates the caps reads already sent, whichever runtime it
    // went to: one of them can answer that runtime's caps from before it.
    capsGen.current += 1;
    // What the box holds now for the runtime on screen, whichever editor sent it.
    if (next.runtime === shown && sent > appliedSave.current) {
      appliedSave.current = sent;
      capsRuntime.current = next.runtime;
      setCaps(next);
    } else {
      // Or a save sent later is already applied and this answer may be from
      // before it: the box's caps now, not this older map.
      // A read the bump outdated may have been the one bringing the shown
      // runtime's caps: read again now, not at the next poll.
      loadCaps();
    }
    if (editorOnScreen) {
      // A save answered for another runtime is said by the editor itself.
      if (next.runtime === editedOn) setSavedAfterSwitch(null);
      return next.runtime === editedOn;
    }
    // Gone, but the save landed where it was entered and that runtime is on
    // screen again (switched away and back): its caps above show it.
    if (next.runtime === editedOn && shown === editedOn) return false;
    // The PUT went through all the same, and the editor that sent it is gone
    // (the spend or the caps moved on first): the card says where it went.
    const movedTo = shown !== editedOn ? shown : held;
    if (movedTo) setSavedAfterSwitch({ agentId, edited: editedOn, saved: next.runtime, shown: movedTo });
    return false;
  }, [loadCaps]);

  const offScreen = useOffScreen();
  useEffect(() => {
    if (offScreen) return;
    let cancelled = false;
    const load = () => {
      fetch("/setup-api/ai-models/spend", { cache: "no-store" })
        .then((res) => res.json() as Promise<SpendResponse>)
        .then((body) => {
          if (!cancelled && body && typeof body === "object") setResponse(body);
        })
        .catch(() => {
          if (!cancelled) setResponse({ available: false, reason: "unreachable" });
        });
    };
    load();
    loadCaps();
    const timer = setInterval(() => {
      load();
      loadCaps();
    }, POLL_MS);
    return () => {
      cancelled = true;
      clearInterval(timer);
    };
  }, [loadCaps, offScreen]);

  const report = response?.available ? response.report : null;
  const reportRuntime = report?.runtime ?? null;
  useEffect(() => {
    shownRuntime.current = reportRuntime;
  }, [reportRuntime]);
  const anyClawai = !!report?.agents.some((a) => a.month.rows.some((r) => r.kind === "clawai"));
  return (
    <div className="set-rows" data-testid="agent-spend-card" aria-busy={response ? undefined : "true"}>
      {!response && <p className="k-pad k-small">{t("agentSpend.loading")}</p>}
      {response && !response.available && <p className="k-pad" data-testid="agent-spend-unavailable">{t("agentSpend.unreadable")}</p>}
      {report && savedAfterSwitch?.shown === report.runtime && (
        <div className="k-pad">
          <Note tone="warn" testId="agent-spend-saved-after-switch">
            {t("agentSpend.savedAfterSwitch", {
              agent: savedAfterSwitch.agentId,
              edited: RUNTIME_LABEL[savedAfterSwitch.edited] ?? savedAfterSwitch.edited,
              saved: RUNTIME_LABEL[savedAfterSwitch.saved] ?? savedAfterSwitch.saved,
              shown: RUNTIME_LABEL[savedAfterSwitch.shown] ?? savedAfterSwitch.shown,
            })}
          </Note>
        </div>
      )}
      {report && !report.complete && <div className="k-pad"><Note tone="warn" live={false} testId="agent-spend-partial">{t("agentSpend.partial")}</Note></div>}
      {/* The figures first; how they are counted is said under them. */}
      {report?.agents.map((agent) => <AgentBlock key={agent.agentId} agent={agent} runtime={report.runtime} caps={caps} onCapsSaved={onCapsSaved} t={t} />)}
      {report && (
        <div className="k-pad">
          <p className="k-small">{t("agentSpend.helper", { zone: report.timeZone })}{anyClawai && <> {t("agentSpend.clawaiNote")}</>}</p>
          <p className="k-small" data-testid="agent-spend-runtime" data-runtime={report.runtime}>{t("agentSpend.runtime", { runtime: RUNTIME_LABEL[report.runtime] ?? report.runtime })}</p>
        </div>
      )}
    </div>
  );
}
