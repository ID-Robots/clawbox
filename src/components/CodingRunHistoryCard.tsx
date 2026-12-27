"use client";

import { useCallback, useEffect, useState, type ReactNode } from "react";
import { useT } from "@/lib/i18n";
import { formatBytes } from "@/lib/format-bytes";
import { onCodingAgentChanged } from "@/lib/ui-events";
import type { HistoryRetentionMode } from "@/lib/coding-run-history";
import { ButtonLink, Icon, Note, Pad, Row, Select } from "./kit";

/**
 * Finished tasks on the Coding Agent's settings page (TASK-1178): what
 * the box keeps of finished runs — Standard or Keep everything — what that
 * weighs, whether the disk guard is holding the history back, and Export all
 * history. Kept lean on purpose: the mode's hint is the one sentence of
 * explanation, and the older runs themselves are on each project's Runs tab
 * ("Show older"). The archive mode, its tab, its per-run zips and its Clear
 * went in SCA2 C1 (2026-10-30).
 *
 * The SETTING is saved through the settings panel's own write chain (`onSave`,
 * POST /setup-api/coding-agent/enable) like every other setting there; the
 * figures come from GET /setup-api/coding-agent/history, read here and again
 * after every save.
 */

/** The wire shape of GET /setup-api/coding-agent/history — RunHistorySummary. */
export interface RunHistorySummaryWire {
  mode: HistoryRetentionMode;
  liveKept: number;
  counts: { live: number; older: number };
  usage: {
    runsFile: number;
    olderRuns: number;
    evidence: number;
    inputs: number;
    streams: number;
    transcripts: number;
    total: number;
    truncated: boolean;
  } | null;
  disk: { freeBytes: number | null; totalBytes: number | null; minFreeBytes: number; low: boolean };
  transcripts: { file: string; label: string; days: number | null; kept: boolean; readable: boolean }[];
}

const MODES: readonly HistoryRetentionMode[] = ["standard", "everything"];
const MODE_LABEL: Record<HistoryRetentionMode, string> = {
  standard: "codingAgent.history.modeStandard",
  everything: "codingAgent.history.modeEverything",
};
const MODE_HINT: Record<HistoryRetentionMode, string> = {
  standard: "codingAgent.history.modeStandardHint",
  everything: "codingAgent.history.modeEverythingHint",
};

export default function CodingRunHistoryCard({
  mode,
  liveKept,
  saving,
  onSave,
  error,
}: {
  mode: HistoryRetentionMode;
  liveKept: number;
  saving: boolean;
  /** Save through the panel's chain; resolves null when the write was refused. */
  onSave: (patch: Record<string, unknown>) => Promise<unknown>;
  /** The panel's refusal for this card's slot, drawn under the controls. */
  error: ReactNode;
}) {
  const { t, locale } = useT();
  const [summary, setSummary] = useState<RunHistorySummaryWire | null>(null);
  const [summaryFailed, setSummaryFailed] = useState(false);

  const refresh = useCallback(async () => {
    try {
      const res = await fetch("/setup-api/coding-agent/history", { cache: "no-store" });
      if (!res.ok) throw new Error(String(res.status));
      setSummary(await res.json() as RunHistorySummaryWire);
      setSummaryFailed(false);
    } catch {
      setSummaryFailed(true);
    }
  }, []);

  // Again after every save: the transcript period and the warning both follow
  // the setting the server now holds. The card's first read, like the panel's:
  // it has no other moment to ask, and each answer is one render.
  // eslint-disable-next-line react-hooks/set-state-in-effect
  useEffect(() => { void refresh(); }, [refresh, mode]);
  // And whenever the coding agent says it changed — the app's Clear history
  // (on the same page) deletes runs this card counts.
  useEffect(() => onCodingAgentChanged(() => { void refresh(); }), [refresh]);

  const bytes = (n: number | null | undefined) => formatBytes(n ?? null, locale) ?? "0 B";
  // What the NEXT run to join the list will take away under this setting —
  // under standard, every older run a "keep everything" spell left behind.
  const pending = mode === "standard" ? summary?.counts.older ?? 0 : 0;

  const label = t("codingAgent.history.modeLabel");
  return (
    <div data-testid="coding-agent-history-card" className="co-block">
      <Row label={label} help={<span data-testid="coding-agent-history-mode-hint">{t(MODE_HINT[mode], { count: liveKept })}</span>} wrap>
        <Select value={mode} disabled={saving} aria-label={label} testId="coding-agent-history-mode" onChange={(e) => void onSave({ historyRetention: e.target.value })}>
          {MODES.map((m) => <option key={m} value={m}>{t(MODE_LABEL[m])}</option>)}
        </Select>
      </Row>
      {(pending > 0 || summary?.disk.low || (mode === "everything" && (summary?.transcripts.length ?? 0) > 0)) && (
        <Pad>
          <div className="co-fold">
            {pending > 0 && <Note tone="warn" testId="coding-agent-history-pending">{t("codingAgent.history.pendingDelete", { count: pending })}</Note>}
            {summary?.disk.low && <Note tone="warn" testId="coding-agent-history-low-disk">{t("codingAgent.history.lowDisk", { min: bytes(summary.disk.minFreeBytes), count: liveKept })}</Note>}
            {mode === "everything" && summary && summary.transcripts.length > 0 && (
              <ul className="co-plain" data-testid="coding-agent-history-transcripts">
                {summary.transcripts.map((f) => (
                  <li key={f.file} className={f.kept ? "k-small" : "k-small co-warn"}>
                    <Icon name={f.kept ? "check_circle" : "warning"} />
                    <span className="co-text">
                      {f.kept ? t("codingAgent.history.transcriptsKept", { file: f.label })
                        : f.readable ? t("codingAgent.history.transcriptsNotKept", { file: f.label })
                          : t("codingAgent.history.transcriptsUnreadable", { file: f.label })}
                    </span>
                  </li>
                ))}
              </ul>
            )}
          </div>
        </Pad>
      )}
      {error}
      {/* What it weighs, the counts and the free space, read together, and the one whole-history action: the download. */}
      <Row
        label={t("codingAgent.history.exportAll")} wrap
        help={
          <span data-testid="coding-agent-history-usage">
            {summary?.usage ? (
              <>
                {t("codingAgent.history.usage", { size: bytes(summary.usage.total) })}{" "}
                {t("codingAgent.history.usageCounts", { live: summary.counts.live, older: summary.counts.older })}
                {summary.disk.freeBytes !== null && <> · {t("codingAgent.history.usageFree", { free: bytes(summary.disk.freeBytes) })}</>}
              </>
            ) : t(summaryFailed || summary ? "codingAgent.history.usageUnknown" : "codingAgent.history.usageMeasuring")}
          </span>
        }
      >
        <ButtonLink small icon="download" href="/setup-api/coding-agent/history/export" download testId="coding-agent-history-export">{t("codingAgent.app.download")}</ButtonLink>
      </Row>
    </div>
  );
}
