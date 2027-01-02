"use client";

import { useEffect, useState } from "react";
import { useOffScreen } from "@/lib/mobile-back";
import { formatFreesUpAt } from "@/lib/clawai-allowance";
import { useT } from "@/lib/i18n";
import { Bar, Fold, Loading, Note, Row, Section } from "./kit";
import { API, errorText, formatCount, formatTokens, formatWhen, prJson, type CostSummary, useStableT } from "./prime-radiant-ui";

/**
 * Tokens per run id — each ingest job and each night — from the usage route
 * (`GET costs`), read again whenever `key` changes and, with `everyMs`, on a
 * timer meanwhile (a job that is still running). Null until the first answer;
 * a refusal leaves whatever was there (usage is a footnote, never an error).
 */
export function useTokensByRun(key: unknown, everyMs = 0): ReadonlyMap<string, number> | null {
  const [byRun, setByRun] = useState<ReadonlyMap<string, number> | null>(null);
  const offScreen = useOffScreen();
  useEffect(() => {
    if (offScreen) return;
    const ctl = new AbortController();
    const read = () =>
      prJson<CostSummary>(`${API}/costs`, { signal: ctl.signal })
        .then((s) => {
          if (ctl.signal.aborted || !Array.isArray(s?.byRun)) return;
          setByRun(new Map(s.byRun.flatMap((r) => (r.runId ? [[r.runId, r.tokensIn + r.tokensOut] as [string, number]] : []))));
        })
        .catch(() => undefined);
    void read();
    const timer = everyMs > 0 ? setInterval(() => void read(), everyMs) : null;
    return () => {
      ctl.abort();
      if (timer) clearInterval(timer);
    };
  }, [key, everyMs, offScreen]);
  return byRun;
}

/**
 * Model usage, in Settings: tokens sent and received and the model calls
 * that used them — all told, by task and by model, and per import and night
 * on demand. Tokens only: Prime Radiant puts no price on screen. The claim
 * embeddings of the contradiction pass are named as not measured, because the
 * embedder reports no usage, so a total is never shown as complete when it
 * is not.
 *
 * Under the totals, the allowance meter (`GET costs?allowance=1`): Prime
 * Radiant's tokens in the allowance's rolling week, which the ClawBox AI plan
 * counts like chat, beside how much of the weekly pool is used. When the pool
 * or the burst ceiling is spent it says what stops and when it frees up.
 */
export default function PrimeRadiantUsage({ revision }: { revision: number }) {
  const { t, locale } = useT();
  const stableT = useStableT();
  const [summary, setSummary] = useState<CostSummary | null>(null);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    const ctl = new AbortController();
    // The totals at once: the allowance answer waits on the ClawBox AI portal
    // (up to five seconds), the totals only on this box (B12). Whichever comes
    // second never replaces the one with the meter.
    let withMeter = false;
    prJson<CostSummary>(`${API}/costs`, { signal: ctl.signal })
      .then((s) => {
        if (!withMeter) setSummary(s);
      })
      .catch(() => undefined);
    prJson<CostSummary>(`${API}/costs?allowance=1`, { signal: ctl.signal })
      .then((s) => { withMeter = true; setSummary(s); setError(null); })
      .catch((err) => {
        if ((err as Error)?.name === "AbortError") return;
        setError(errorText(err, stableT));
      });
    return () => ctl.abort();
  }, [revision, stableT]);

  /** What the model was asked for, in words; a kind of work this app does not know yet keeps the box's name for it. */
  const work = (operation: string) => { const key = `primeRadiant.costs.work.${operation.replace(/[.-]([a-z])/g, (_, c: string) => c.toUpperCase())}`; const said = t(key); return said === key ? operation : said; };
  const n = (v: number) => formatCount(v, locale);
  const tok = (v: number) => formatTokens(v, locale);
  const total = summary ? summary.totals.tokensIn + summary.totals.tokensOut : 0;
  const meter = summary?.allowance ?? null;
  const account = meter?.account ?? null;
  const freesUp = (resetAt: string | null) => (account?.available ? formatFreesUpAt(resetAt, { locale, timeZone: account.timeZone }) : null);
  /** The window that refuses calls now: the weekly pool first, else the burst ceiling over it. */
  const spent = account?.available ? (account.weekly.isOverLimit ? account.weekly : account.burst?.isOverLimit ? account.burst : null) : null;
  const spentAt = spent ? freesUp(spent.resetAt) : null;
  const weeklyAt = account?.available && !spent ? freesUp(account.weekly.resetAt) : null;

  const percent = account?.available ? account.weekly.percentUsed : null;
  // A spent ClawBox AI allowance stops nothing the box's own engine or the owner's Anthropic account writes.
  const stopped = !!spent && meter?.engine !== "local" && meter?.engine !== "anthropic";

  return (
    <Section title={t("primeRadiant.usage.title")} about={t("primeRadiant.usage.about")} testId="prime-radiant-usage">
      {error && <div className="k-pad"><Note tone="bad">{error}</Note></div>}
      {!summary && !error && <Loading label={t("primeRadiant.loading")} rows={2} />}
      {summary && (
        <>
          {meter && (
            <div data-testid="prime-radiant-usage-allowance">
              {account?.available && percent !== null && (
                <div className="k-pad" data-testid="prime-radiant-usage-allowance-weekly">
                  <p className="k-split"><span>{t("primeRadiant.usage.allowance.weekly", { percent: n(percent) })}</span>{weeklyAt && <span className="k-small">{t("primeRadiant.usage.allowance.freesUp", { at: weeklyAt })}</span>}</p>
                  <Bar percent={percent} tone={percent >= 100 ? "bad" : percent >= 80 ? "warn" : undefined} label={t("primeRadiant.usage.allowance.title")} />
                </div>
              )}
              {stopped && (
                <div className="k-pad"><Note tone="warn" testId="prime-radiant-usage-allowance-spent">{spentAt ? t("primeRadiant.usage.allowance.spentAt", { at: spentAt }) : t("primeRadiant.usage.allowance.spent")}</Note></div>
              )}
              {meter.engine === "local" && <div className="k-pad k-small" data-testid="prime-radiant-usage-engine-local">{t("primeRadiant.usage.engineLocal")}</div>}
              {meter.engine === "anthropic" && <div className="k-pad k-small" data-testid="prime-radiant-usage-engine-anthropic">{t("primeRadiant.usage.engineAnthropic")}</div>}
              {/* On the box's own engine with no ClawBox AI call in the window, the share is no news: the line above says it. */}
              {!(meter.engine === "local" && meter.primeRadiant.calls === 0) && (
                <div className="k-pad k-small">{t("primeRadiant.usage.allowance.share", { days: n(meter.windowDays), tokens: tok(meter.primeRadiant.tokensIn + meter.primeRadiant.tokensOut), calls: n(meter.primeRadiant.calls) })}</div>
              )}
              {/* The window's calls to the box's own engine, whichever engine writes now. */}
              {(meter.local?.calls ?? 0) > 0 && (
                <div className="k-pad k-small" data-testid="prime-radiant-usage-local">
                  {t("primeRadiant.usage.local", { days: n(meter.windowDays), tokens: tok((meter.local?.tokensIn ?? 0) + (meter.local?.tokensOut ?? 0)), calls: n(meter.local?.calls ?? 0) })}
                </div>
              )}
              {account && !account.available && (
                <div className="k-pad k-small" data-testid="prime-radiant-usage-allowance-unread">{account.reason === "not_connected" ? t("primeRadiant.usage.allowance.notConnected") : t("primeRadiant.usage.allowance.unread")}</div>
              )}
            </div>
          )}
          <Fold plain title={t("primeRadiant.usage.details")} buttonTestId="prime-radiant-usage-more">
            <div className="k-pad" data-testid="prime-radiant-usage-total">{t("primeRadiant.usage.total", { tokens: tok(total), sent: tok(summary.totals.tokensIn), received: tok(summary.totals.tokensOut), calls: n(summary.totals.calls) })}</div>
            {summary.byOperation.length > 0 && <Row label={t("primeRadiant.costs.byOperation")} help={<span data-testid="prime-radiant-usage-by-task">{summary.byOperation.map((o) => `${work(o.operation)} ${tok(o.tokensIn + o.tokensOut)}`).join(" · ")}</span>} />}
            {summary.byModel.length > 0 && <Row label={t("primeRadiant.costs.byModel")} help={<span data-testid="prime-radiant-usage-by-model">{summary.byModel.map((m) => `${m.model} ${tok(m.tokensIn + m.tokensOut)}`).join(" · ")}</span>} />}
            {summary.notMeasured.length > 0 && <div className="k-pad k-small" data-testid="prime-radiant-usage-not-measured">{summary.notMeasured.map((m) => <p key={m.operation}>{t(`primeRadiant.costs.notMeasured.${m.operation}`)}</p>)}</div>}
            {summary.byRun.length === 0 ? <div className="k-pad k-small">{t("primeRadiant.costs.none")}</div> : (
              <div className="k-pad pr-runs" tabIndex={0} role="region" aria-label={t("primeRadiant.costs.byRun")}>
                <table data-testid="prime-radiant-usage-runs">
                  <thead>
                    <tr>{(["run", "when", "calls", "tokensIn", "tokensOut"] as const).map((key) => <th key={key} scope="col">{t(`primeRadiant.costs.${key}`)}</th>)}</tr>
                  </thead>
                  <tbody>
                    {summary.byRun.map((r) => (
                      <tr key={`${r.kind}:${r.runId ?? "none"}`}><td>{t(`primeRadiant.costs.kind.${r.kind}`)}</td><td>{formatWhen(r.firstAt, locale)}</td><td data-is={t("primeRadiant.costs.calls")}>{n(r.calls)}</td><td data-is={t("primeRadiant.costs.tokensIn")}>{tok(r.tokensIn)}</td><td data-is={t("primeRadiant.costs.tokensOut")}>{tok(r.tokensOut)}</td></tr>
                    ))}
                  </tbody>
                </table>
              </div>
            )}
          </Fold>
        </>
      )}
    </Section>
  );
}
