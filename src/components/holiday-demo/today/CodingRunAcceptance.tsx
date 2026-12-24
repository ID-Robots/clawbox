"use client";

/**
 * A run's ACCEPTANCE CHECKS on its page (src/lib/coding-acceptance.ts): the
 * list that defines done, what the separate checker found for each one and
 * the evidence it gave, the fix round, and why the list was not checked when
 * it was not. While the run is a draft, queued, or running and its checker
 * has not looked yet, the owner edits the list here (1 to 5 checks), saved
 * through POST /setup-api/coding-agent/acceptance, whose refusals are shown
 * in the owner's language by their code.
 *
 * Nothing is drawn for a run without a record — the feature off when it was
 * made, or a run that is never held to a list — so such a page is exactly
 * what it was. All passed is one quiet line, the way a met deliverable is.
 *
 * Also here: the compact list a team task shows beside its reviewer's notes.
 */
import { useState, type ReactNode } from "react";
import { useT } from "./words";
import {
  ACCEPTANCE_EVIDENCE,
  DELIVERABLE_CHECK_ID,
  MAX_CHECK_TEXT_CHARS,
  MAX_CHECKS,
  acceptanceEditable,
  type AcceptanceEvidence,
  type AcceptanceResultValue,
  type RunAcceptance,
} from "@/lib/coding-acceptance";
import type { CodingRunStatus } from "@/lib/coding-agent-status";
import { artifactUrl } from "@/lib/use-coding-agent-activity";
import { BTN_PRIMARY, BTN_QUIET, BTN_SECONDARY, CARD_SURFACE, FIELD, INSET_SURFACE, SECTION_LABEL } from "@/components/coding-agent-ui";

type Translate = (key: string, params?: Record<string, string | number>) => string;

/** What a check's chip says: the checker's result, or none yet. */
export type CheckShown = AcceptanceResultValue | "pending";

/** An evidence folder's file, as the runs listing names it. */
interface ArtifactView {
  name: string;
  kind?: string;
}

/** The part of a run this card reads. */
export interface AcceptanceRunView {
  id: string;
  status: CodingRunStatus;
  filesTouched: string[];
  acceptance?: RunAcceptance | null;
  artifacts?: ArtifactView[];
}

const EVIDENCE_KEY: Record<AcceptanceEvidence, string> = {
  test: "codingAgent.acceptanceEvidenceTest",
  command: "codingAgent.acceptanceEvidenceCommand",
  screenshot: "codingAgent.acceptanceEvidenceScreenshot",
  file: "codingAgent.acceptanceEvidenceFile",
};

const RESULT_KEY: Record<CheckShown, string> = {
  pass: "codingAgent.acceptanceResultPass",
  fail: "codingAgent.acceptanceResultFail",
  unverified: "codingAgent.acceptanceResultUnverified",
  pending: "codingAgent.acceptanceResultPending",
};

const RESULT_TONE: Record<CheckShown, string> = {
  pass: "text-emerald-300 border-emerald-400/40",
  fail: "text-red-300 border-red-400/40",
  unverified: "text-amber-300 border-amber-400/40",
  pending: "text-[var(--text-muted)] border-white/15",
};

const RESULT_ICON: Record<CheckShown, string> = {
  pass: "check_circle",
  fail: "cancel",
  unverified: "help",
  pending: "radio_button_unchecked",
};

const STATE_KEY: Record<RunAcceptance["state"], string> = {
  drafting: "codingAgent.acceptanceStateDrafting",
  ready: "codingAgent.acceptanceStateReady",
  checking: "codingAgent.acceptanceStateChecking",
  fixing: "codingAgent.acceptanceStateFixing",
  passed: "codingAgent.acceptanceStatePassed",
  failed: "codingAgent.acceptanceStateFailed",
  unchecked: "codingAgent.acceptanceStateUnchecked",
};

/** The route's refusal codes the card words itself; any other is the route's own sentence. */
const REFUSAL_KEY: Record<string, string> = {
  too_few: "codingAgent.acceptanceRefusedTooFew",
  too_many: "codingAgent.acceptanceRefusedTooMany",
  bad_text: "codingAgent.acceptanceRefusedBadText",
  bad_evidence: "codingAgent.acceptanceRefusedBadEvidence",
  not_editable: "codingAgent.acceptanceRefusedNotEditable",
  off: "codingAgent.acceptanceRefusedOff",
};

/** The checker's result for one check (or the deliverable), or "pending" while it has none. */
export function checkShown(a: RunAcceptance, id: string): CheckShown {
  return a.results.find((r) => r.id === id)?.result ?? "pending";
}

/**
 * Every check — and the deliverable, when it was judged — passed, and the
 * checker found no change outside them: the card is one quiet line.
 */
export function acceptanceAllPassed(a: RunAcceptance): boolean {
  return a.state === "passed" && a.checks.length > 0 && a.checks.every((c) => checkShown(a, c.id) === "pass")
    && a.results.every((r) => r.result === "pass") && (a.outside ?? []).length === 0;
}

/** May the owner still change the list: the run has not settled and the checker has not looked. */
export function acceptanceOwnerEditable(run: Pick<AcceptanceRunView, "status" | "acceptance">): boolean {
  const a = run.acceptance;
  if (!a) return false;
  return (run.status === "draft" || run.status === "queued" || run.status === "running") && acceptanceEditable(a);
}

/** The picture an evidence sentence names, by its file name — the last one it mentions. */
export function screenshotNamed(evidence: string): string | null {
  const names = evidence.match(/[\w.-]+\.(?:png|jpe?g|webp|gif)\b/gi);
  return names && names.length ? names[names.length - 1] : null;
}

/**
 * The link to a screenshot a check's evidence names, when one of the runs it
 * could be in (the checker's, then the run's own) has a file of that name in
 * its evidence folder. Never a guess: a name no folder holds is no link.
 */
export function screenshotLink(evidence: string, places: readonly { id: string; artifacts?: ArtifactView[] }[]): string | null {
  const name = screenshotNamed(evidence);
  if (!name) return null;
  for (const place of places) {
    if (place.artifacts?.some((f) => f.name === name)) return artifactUrl(place.id, name);
  }
  return null;
}

/** A refusal from the acceptance route, in the owner's language where its code is known. */
function refusalText(t: Translate, code: unknown, error: unknown): string {
  if (typeof code === "string" && REFUSAL_KEY[code]) return t(REFUSAL_KEY[code]);
  return typeof error === "string" && error.trim() ? error.trim() : t("codingAgent.acceptanceSaveFailed");
}

function ResultChip({ shown, label }: { shown: CheckShown; label: string }) {
  return (
    <span className={`inline-flex shrink-0 items-center gap-1 rounded-full border px-1.5 py-0.5 text-[10px] font-semibold ${RESULT_TONE[shown]}`}>
      <span className="material-symbols-rounded" style={{ fontSize: 12 }} aria-hidden="true">{RESULT_ICON[shown]}</span>
      {label}
    </span>
  );
}

interface DraftRow {
  text: string;
  evidence: AcceptanceEvidence;
}

interface Props {
  run: AcceptanceRunView;
  /** The checker's own run, when the list loaded it: its evidence folder may hold the screenshot a check names. */
  checker?: { id: string; artifacts?: ArtifactView[] } | null;
  /** The app's chip naming another run (a button when that run is on the box). */
  runChip?: (id: string, label: string, testId: string) => ReactNode;
  /** The list was saved: the route's answer is the run as it now stands. */
  onSaved?: () => void;
}

export default function CodingRunAcceptance({ run, checker, runChip, onSaved }: Props) {
  const { t } = useT();
  const [rows, setRows] = useState<DraftRow[] | null>(null);
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const a = run.acceptance;
  if (!a) return null;

  const live = run.status === "draft" || run.status === "queued" || run.status === "running" || run.status === "paused";
  const editable = acceptanceOwnerEditable(run);
  const editing = rows !== null && editable;
  const places = [...(checker ? [checker] : []), { id: run.id, artifacts: run.artifacts }];
  const checkerChip = a.checkerRunId && runChip ? runChip(a.checkerRunId, t("codingAgent.acceptanceCheckedBy", { id: a.checkerRunId }), "coding-agent-acceptance-checker") : null;

  // All passed: one line, like a met deliverable.
  if (acceptanceAllPassed(a) && !editing) {
    return (
      <p className="mt-3 px-1 text-[11px] text-[var(--text-muted)] break-words flex items-start gap-1.5 flex-wrap" data-testid="coding-agent-acceptance" data-state="passed">
        <span className="material-symbols-rounded text-emerald-400 shrink-0" style={{ fontSize: 14 }} aria-hidden="true">check_circle</span>
        <span data-testid="coding-agent-acceptance-verdict">{t("codingAgent.acceptanceAllPassed", { n: a.checks.length })}</span>
        {a.fixRounds > 0 && <span data-testid="coding-agent-acceptance-fix-rounds">· {t("codingAgent.acceptanceFixRounds", { n: a.fixRounds })}</span>}
        {checkerChip}
      </p>
    );
  }

  // Not checked, and why — said from the record's own fields.
  // A run below the size is never asked for a list (TASK-3514): no list is that, too.
  const belowSize = !live && run.status === "completed" && (a.state === "ready" || (a.state === "drafting" && a.checks.length === 0)) && !a.given && run.filesTouched.length < a.minFiles;
  const settledUnlooked = !live && (a.state === "ready" || a.state === "drafting");
  const stateKey = settledUnlooked ? STATE_KEY.unchecked : STATE_KEY[a.state];
  const outside = a.outside ?? [];
  const why = belowSize
    ? t("codingAgent.acceptanceBelowSize", { files: run.filesTouched.length, min: a.minFiles })
    : a.state === "drafting"
      ? (a.note
        ? t("codingAgent.acceptanceDraftRefused", { reason: a.note })
        : live ? t("codingAgent.acceptanceDrafting", { min: a.minFiles }) : t("codingAgent.acceptanceNoDraft"))
      : a.state === "fixing"
        ? t("codingAgent.acceptanceFixing")
        : a.state === "unchecked" && a.note
          ? t("codingAgent.acceptanceNotChecked", { reason: a.note })
          : null;
  const deliverable = a.results.find((r) => r.id === DELIVERABLE_CHECK_ID) ?? null;
  const pendingLabel = settledUnlooked || a.state === "unchecked" ? t("codingAgent.acceptanceStateUnchecked") : t(RESULT_KEY.pending);

  const startEditing = () => {
    setError(null);
    setRows(a.checks.length ? a.checks.map((c) => ({ text: c.text, evidence: c.evidence })) : [{ text: "", evidence: "test" }]);
  };
  const save = async () => {
    if (!rows) return;
    setSaving(true);
    setError(null);
    try {
      // Empty rows are left out rather than refused: an "Add" pressed once too
      // often is not a mistake worth a message.
      const checks = rows.map((r) => ({ text: r.text.trim(), evidence: r.evidence })).filter((r) => r.text);
      const res = await fetch("/setup-api/coding-agent/acceptance", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ runId: run.id, checks }),
      });
      if (!res.ok) {
        const body = await res.json().catch(() => ({})) as { code?: unknown; error?: unknown };
        setError(refusalText(t, body.code, body.error));
        return;
      }
      setRows(null);
      onSaved?.();
    } catch {
      setError(t("codingAgent.acceptanceSaveFailed"));
    } finally {
      setSaving(false);
    }
  };

  return (
    <div className={`mt-3 ${CARD_SURFACE} px-4 py-3`} data-testid="coding-agent-acceptance" data-state={a.state}>
      <p className={SECTION_LABEL}>
        {t("codingAgent.acceptanceTitle")}
        <span className="normal-case tracking-normal font-normal text-[var(--text-secondary)]" data-testid="coding-agent-acceptance-state">· {t(stateKey)}</span>
      </p>
      {why && (
        <p className={`mt-1.5 text-[11px] break-words ${a.state === "unchecked" || belowSize ? "text-amber-300/90" : "text-[var(--text-secondary)]"}`} data-testid="coding-agent-acceptance-why">
          {a.state === "checking" || a.state === "fixing" ? <span aria-hidden="true" className="mr-1.5 inline-block w-1.5 h-1.5 rounded-full bg-sky-300 motion-safe:animate-pulse" /> : null}
          {why}
        </p>
      )}

      {!editing && a.checks.length > 0 && (
        <ul className="mt-2 flex flex-col gap-1.5" data-testid="coding-agent-acceptance-checks">
          {a.checks.map((c) => {
            const shown = checkShown(a, c.id);
            const result = a.results.find((r) => r.id === c.id);
            const shot = result ? screenshotLink(result.evidence, places) : null;
            return (
              <li key={c.id} className={`${INSET_SURFACE} px-3 py-2`} data-testid={`coding-agent-acceptance-check-${c.id}`} data-result={shown}>
                <div className="flex items-start gap-2">
                  <span className="min-w-0 flex-1 text-xs text-[var(--text-primary)] break-words">
                    <span className="mr-1.5 text-[10px] font-semibold uppercase tracking-wider text-[var(--text-muted)]" data-testid={`coding-agent-acceptance-evidence-${c.id}`}>{t(EVIDENCE_KEY[c.evidence])}</span>
                    {c.text}
                  </span>
                  <ResultChip shown={shown} label={shown === "pending" ? pendingLabel : t(RESULT_KEY[shown])} />
                </div>
                {result && (
                  <p className="mt-1 text-[11px] text-[var(--text-secondary)] break-words" data-testid={`coding-agent-acceptance-found-${c.id}`}>
                    {t("codingAgent.acceptanceCheckerSaid", { evidence: result.evidence })}
                    {shot && (
                      <>
                        {" "}
                        <a href={shot} target="_blank" rel="noreferrer" className="text-sky-300 hover:underline" data-testid={`coding-agent-acceptance-shot-${c.id}`}>
                          {t("codingAgent.acceptanceOpenScreenshot")}
                        </a>
                      </>
                    )}
                  </p>
                )}
              </li>
            );
          })}
          {deliverable && (
            <li className={`${INSET_SURFACE} px-3 py-2`} data-testid="coding-agent-acceptance-check-deliverable" data-result={deliverable.result}>
              <div className="flex items-start gap-2">
                <span className="min-w-0 flex-1 text-xs text-[var(--text-primary)] break-words">{t("codingAgent.acceptanceDeliverable")}</span>
                <ResultChip shown={deliverable.result} label={t(RESULT_KEY[deliverable.result])} />
              </div>
              {deliverable.evidence && <p className="mt-1 text-[11px] text-[var(--text-secondary)] break-words">{deliverable.evidence}</p>}
            </li>
          )}
        </ul>
      )}

      {outside.length > 0 && !editing && (
        <div className="mt-2 text-[11px] text-amber-300/90 break-words" data-testid="coding-agent-acceptance-outside">
          <p>{t("codingAgent.acceptanceOutside")}</p>
          <ul className="mt-1 flex flex-col gap-0.5">
            {outside.map((o, i) => (
              <li key={i} className="flex items-start gap-1.5" data-testid={`coding-agent-acceptance-outside-${i}`}>
                <span className="material-symbols-rounded shrink-0" style={{ fontSize: 14 }} aria-hidden="true">warning</span>
                <span className="min-w-0"><span className="font-mono">{o.file}</span> — {o.change}</span>
              </li>
            ))}
          </ul>
        </div>
      )}

      {(a.fixRounds > 0 || checkerChip) && !editing && (
        <p className="mt-2 text-[11px] text-[var(--text-secondary)] flex items-center gap-2 flex-wrap">
          {a.fixRounds > 0 && <span data-testid="coding-agent-acceptance-fix-rounds">{t("codingAgent.acceptanceFixRounds", { n: a.fixRounds })}</span>}
          {checkerChip}
        </p>
      )}

      {editing && rows && (
        <div className="mt-2" data-testid="coding-agent-acceptance-editor">
          <p className="text-[11px] text-[var(--text-muted)]">{t("codingAgent.acceptanceEditHint", { max: MAX_CHECKS })}</p>
          <ol className="mt-2 flex flex-col gap-1.5">
            {rows.map((row, i) => (
              <li key={i} className="flex items-center gap-1.5">
                <select
                  value={row.evidence}
                  aria-label={t("codingAgent.acceptanceEvidenceLabel", { n: i + 1 })}
                  data-testid={`coding-agent-acceptance-edit-evidence-${i}`}
                  disabled={saving}
                  onChange={(e) => setRows(rows.map((r, j) => (j === i ? { ...r, evidence: e.target.value as AcceptanceEvidence } : r)))}
                  className={`text-base sm:text-xs ${FIELD} w-28 shrink-0`}
                >
                  {ACCEPTANCE_EVIDENCE.map((kind) => <option key={kind} value={kind}>{t(EVIDENCE_KEY[kind])}</option>)}
                </select>
                <input
                  type="text"
                  value={row.text}
                  maxLength={MAX_CHECK_TEXT_CHARS}
                  aria-label={t("codingAgent.acceptanceCheckLabel", { n: i + 1 })}
                  placeholder={t("codingAgent.acceptanceCheckPlaceholder")}
                  data-testid={`coding-agent-acceptance-edit-text-${i}`}
                  disabled={saving}
                  onChange={(e) => setRows(rows.map((r, j) => (j === i ? { ...r, text: e.target.value } : r)))}
                  className={`text-base sm:text-xs ${FIELD} min-w-0 flex-1`}
                />
                <button
                  type="button"
                  aria-label={t("codingAgent.acceptanceRemoveCheck", { n: i + 1 })}
                  title={t("codingAgent.acceptanceRemoveCheck", { n: i + 1 })}
                  data-testid={`coding-agent-acceptance-edit-remove-${i}`}
                  disabled={saving}
                  onClick={() => setRows(rows.filter((_, j) => j !== i))}
                  className={`${BTN_QUIET} shrink-0 px-2`}
                >
                  <span className="material-symbols-rounded" style={{ fontSize: 16 }} aria-hidden="true">close</span>
                </button>
              </li>
            ))}
          </ol>
          <div className="mt-2 flex items-center gap-2 flex-wrap">
            <button
              type="button"
              data-testid="coding-agent-acceptance-edit-add"
              disabled={saving || rows.length >= MAX_CHECKS}
              onClick={() => setRows([...rows, { text: "", evidence: "test" }])}
              className={BTN_QUIET}
            >
              {t("codingAgent.acceptanceAddCheck")}
            </button>
            <span className="flex-1" />
            <button type="button" data-testid="coding-agent-acceptance-edit-cancel" disabled={saving} onClick={() => { setRows(null); setError(null); }} className={BTN_SECONDARY}>
              {t("codingAgent.acceptanceCancel")}
            </button>
            <button type="button" data-testid="coding-agent-acceptance-edit-save" disabled={saving} onClick={() => void save()} className={BTN_PRIMARY}>
              {t("codingAgent.acceptanceSave")}
            </button>
          </div>
        </div>
      )}

      {error && (
        <p role="alert" className="mt-2 text-[11px] text-red-300 break-words" data-testid="coding-agent-acceptance-error">{error}</p>
      )}

      {editable && !editing && (
        <button type="button" data-testid="coding-agent-acceptance-edit" onClick={startEditing} className={`${BTN_SECONDARY} mt-2`}>
          {a.checks.length ? t("codingAgent.acceptanceEdit") : t("codingAgent.acceptanceAdd")}
        </button>
      )}
    </div>
  );
}

/**
 * A team task's checks in a few lines, where its reviewer's notes are: each
 * check's evidence kind, its text and the checker's result, and what the
 * checker saw. Nothing for a task with no record or no list.
 */
export function TeamTaskAcceptance({ acceptance, taskId }: { acceptance?: RunAcceptance | null; taskId: string }) {
  const { t } = useT();
  if (!acceptance || acceptance.checks.length === 0) return null;
  const a = acceptance;
  return (
    <span className="mt-1 block" data-testid={`coding-team-task-acceptance-${taskId}`} data-state={a.state}>
      <span className="block text-[10px] font-semibold uppercase tracking-wider text-[var(--text-muted)]">
        {t("codingAgent.acceptanceTitle")} · {t(STATE_KEY[a.state])}
      </span>
      {a.checks.map((c) => {
        const shown = checkShown(a, c.id);
        const result = a.results.find((r) => r.id === c.id);
        return (
          <span key={c.id} className="mt-0.5 flex items-start gap-1.5 text-[11px] break-words" data-testid={`coding-team-task-check-${taskId}-${c.id}`} data-result={shown}>
            <ResultChip shown={shown} label={t(RESULT_KEY[shown])} />
            <span className="min-w-0 flex-1 text-[var(--text-secondary)]">
              <span className="mr-1 text-[10px] uppercase tracking-wider text-[var(--text-muted)]">{t(EVIDENCE_KEY[c.evidence])}</span>
              {c.text}
              {result && <span className="block text-[var(--text-muted)]">{t("codingAgent.acceptanceCheckerSaid", { evidence: result.evidence })}</span>}
            </span>
          </span>
        );
      })}
    </span>
  );
}
