"use client";

import { useCallback, useEffect, useState } from "react";
import { useOffScreen } from "@/lib/mobile-back";
import { useT } from "@/lib/i18n";
import { Button, Fold, Note, Pad, Row, Status, type Tone } from "../kit";
import { useTokensByRun } from "../PrimeRadiantUsage";
import { API, errorText, formatTokens, formatWhen, jsonInit, prJson, shortSha, useStableT, type RunRecord } from "../prime-radiant-ui";

interface NightlyAnswer {
  running: string | null;
  nextRunAt: number | null;
  runs: RunRecord[];
}

const TONE: Record<string, Tone | undefined> = { merged: "good", held: "warn", failed: "bad", interrupted: "warn", running: "busy" };

/** What a night came to, in five numbers, and a sixth when some of the settled were no contradiction at all; null for a night from before they were counted, or one that stopped before it could. */
function countsOf(run: RunRecord): Array<[name: string, n: number]> | null {
  const s = run.summary as { mergedPages?: unknown; putBack?: unknown; settled?: { settled?: unknown; byReason?: Record<string, unknown> }; assistant?: { sent?: unknown }; people?: { waiting?: unknown } | null } | null;
  const counts: Array<[string, unknown]> = [
    ["merged", s?.mergedPages],
    ["putBack", Array.isArray(s?.putBack) ? s.putBack.length : undefined],
    ["settled", s?.settled?.settled],
    ...(s?.settled?.byReason?.["both-hold"] ? [["bothHold", s.settled.byReason["both-hold"]] as [string, unknown]] : []),
    ["assistant", s?.assistant?.sent],
    ["people", s?.people?.waiting],
  ];
  return counts.every((c): c is [string, number] => typeof c[1] === "number") ? counts : null;
}

/** The nightly pass, rows of the "every night" plate: do it now, the night that waits for the owner, and the nights before. */
export default function Nightly({ revision, onChanged }: { revision: number; onChanged: () => void }) {
  const { t, locale } = useT();
  const stableT = useStableT();
  const [state, setState] = useState<NightlyAnswer | null>(null);
  const [busy, setBusy] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [note, setNote] = useState<string | null>(null);
  // The pass Run now started: "has started" is said only while it is still the one running.
  const [started, setStarted] = useState<string | null>(null);

  const load = useCallback(
    () => prJson<NightlyAnswer>(`${API}/nightly`).then(setState).catch((err) => setError(errorText(err, stableT))),
    [stableT],
  );

  // Again on the window's Refresh, so a pass that ended meanwhile is shown as ended.
  useEffect(() => { void load(); }, [load, revision]);

  // While a pass runs, look again every few seconds; nothing is polled otherwise.
  const offScreen = useOffScreen();
  useEffect(() => {
    if (!state?.running || offScreen) return;
    const timer = setInterval(() => { void load(); }, 5000);
    return () => clearInterval(timer);
  }, [state?.running, offScreen, load]);

  const runNow = async () => {
    setBusy("run");
    setError(null);
    setNote(null);
    setStarted(null);
    try {
      const r = await prJson<{ run?: { id?: unknown } }>(`${API}/nightly/run`, jsonInit("POST", {}));
      setStarted(typeof r?.run?.id === "string" ? r.run.id : null);
      await load();
    } catch (err) {
      setError(errorText(err, t));
    } finally {
      setBusy(null);
    }
  };

  const merge = async (branch: string) => {
    setBusy(branch);
    setError(null);
    setNote(null);
    setStarted(null);
    try {
      const r = await prJson<{ commit: string }>(`${API}/nightly/run`, jsonInit("POST", { merge: branch }));
      setNote(t("primeRadiant.nightly.merged", { branch, sha: shortSha(r.commit) }));
      await load();
      onChanged();
    } catch (err) {
      setError(errorText(err, t));
    } finally {
      setBusy(null);
    }
  };

  const runs = state?.runs ?? [];
  // A night's own calls, and those of the import it ran for the nightly folders.
  const tokensByRun = useTokensByRun(state);
  const tokensOf = (run: RunRecord) => {
    const job = (run.summary as { ingest?: { jobId?: unknown } } | null)?.ingest?.jobId;
    return (tokensByRun?.get(run.id) ?? 0) + (typeof job === "string" ? (tokensByRun?.get(job) ?? 0) : 0);
  };
  const row = (run: RunRecord) => {
    const held = run.status === "held" && !!run.branch;
    const reasons = Array.isArray((run.summary as { held?: unknown } | null)?.held) ? (run.summary as { held: string[] }).held : [];
    const counts = countsOf(run);
    return (
      <div key={run.id} className="k-pad pr-night" data-testid="prime-radiant-nightly-run-row" data-status={run.status}>
        <div className="k-split">
          <div>
            <p><Status tone={TONE[run.status]}>{t(`primeRadiant.nightly.status.${run.status}`)}</Status></p>
            <p className="k-small">
              {formatWhen(run.startedAt, locale)}
              {tokensOf(run) > 0 && <span data-testid="prime-radiant-nightly-tokens"> · {t("primeRadiant.tokens", { n: formatTokens(tokensOf(run), locale) })}</span>}
            </p>
            {held && reasons.length > 0 && <p className="k-small">{t("primeRadiant.nightly.because", { why: reasons.map((r) => t(`primeRadiant.nightly.heldReason.${r}`)).join(", ") })}</p>}
          </div>
          {held && (
            <Button busy={busy === run.branch} disabled={busy !== null} title={run.branch ?? undefined} onClick={() => void merge(run.branch as string)} testId="prime-radiant-nightly-merge">
              {busy === run.branch ? t("primeRadiant.nightly.merging") : t("primeRadiant.nightly.merge")}
            </Button>
          )}
        </div>
        {counts && (
          <ul className="k-small pr-bits" data-testid="prime-radiant-nightly-counts">
            {counts.map(([name, n]) => <li key={name}>{t(`primeRadiant.nightly.count.${name}`, { n })}</li>)}
          </ul>
        )}
        {held && <p className="k-small">{t("primeRadiant.nightly.heldHelp")}</p>}
      </div>
    );
  };
  // A night that waits for the owner is in sight; the ones that are over are folded.
  const waits = runs.filter((r) => r.status === "held" && r.branch);
  const over = runs.filter((r) => !(r.status === "held" && r.branch)).slice(0, 10);
  return (
    <div data-testid="prime-radiant-nightly">
      <Row label={t("primeRadiant.nightly.title")} help={state?.running ? t("primeRadiant.nightly.runningHelp") : t("primeRadiant.nightly.runHelp")}>
        <Button busy={!!state?.running || busy === "run"} disabled={busy !== null || !!state?.running} onClick={() => void runNow()} testId="prime-radiant-nightly-run">
          {state?.running ? t("primeRadiant.nightly.running") : t("primeRadiant.nightly.runNow")}
        </Button>
      </Row>
      {error && <div className="k-pad"><Note tone="bad">{error}</Note></div>}
      {note && <div className="k-pad"><Note tone="good">{note}</Note></div>}
      {!note && started !== null && state?.running === started && <div className="k-pad"><Note testId="prime-radiant-nightly-started">{t("primeRadiant.nightly.started")}</Note></div>}
      {waits.map(row)}
      <Fold plain keep title={t("primeRadiant.nightly.before")}>
        {over.length === 0 ? state && <Pad><p className="k-small">{t("primeRadiant.nightly.none")}</p></Pad> : over.map(row)}
      </Fold>
    </div>
  );
}
