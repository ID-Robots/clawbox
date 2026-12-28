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
import { useT } from "@/lib/i18n";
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
import { timeAgo } from "./clawkeep-ui";
import { Button, Buttons, Field, Icon, Note, Section, Select, Status, type Tone } from "./kit";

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

const RESULT_TONE: Partial<Record<CheckShown, "good" | "warn" | "bad">> = { pass: "good", fail: "bad", unverified: "warn" };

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
  // They still failed; who took the run so is its own line.
  accepted: "codingAgent.acceptanceStateFailed",
};
const STATE_TONE: Partial<Record<RunAcceptance["state"], Tone>> = { drafting: "busy", checking: "busy", fixing: "busy", passed: "good", failed: "bad", unchecked: "warn", accepted: "warn" };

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

/** One check: its sign, what it says, and its result as a word. */
function Found({ shown, label, testId, children }: { shown: CheckShown; label: string; testId: string; children: ReactNode }) {
  return (
    <li data-testid={testId} data-result={shown} data-tone={RESULT_TONE[shown]}>
      <Icon name={RESULT_ICON[shown]} />
      <div>{children}</div>
      <span className="co-result k-small">{label}</span>
    </li>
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
      <p className="co-ok" data-testid="coding-agent-acceptance" data-state="passed">
        <Icon name="check_circle" />
        <span data-testid="coding-agent-acceptance-verdict">{t("codingAgent.acceptanceAllPassed", { n: a.checks.length })}</span>
        {a.fixRounds > 0 && <span className="k-small" data-testid="coding-agent-acceptance-fix-rounds">{t("codingAgent.acceptanceFixRounds", { n: a.fixRounds })}</span>}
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

  const kind = (evidence: AcceptanceEvidence, testId?: string) => <span className="k-small" data-testid={testId}>{t(EVIDENCE_KEY[evidence])}</span>;
  return (
    <div data-testid="coding-agent-acceptance" data-state={a.state}>
      <Section title={t("codingAgent.acceptanceTitle")} action={<Status tone={settledUnlooked ? "warn" : STATE_TONE[a.state]} testId="coding-agent-acceptance-state">{t(stateKey)}</Status>}>
        {why && <p className={`co-in${a.state === "unchecked" || belowSize ? " co-warn" : ""}`} data-testid="coding-agent-acceptance-why">{why}</p>}
        {a.accepted && (
          <p className="co-in" data-testid="coding-agent-acceptance-accepted">
            {t(a.accepted.by === "owner" ? "codingAgent.stepAcceptedByOwner" : "codingAgent.stepAcceptedByAssistant")} · {timeAgo(a.accepted.at, t)}{a.accepted.reason && <> — {a.accepted.reason}</>}
          </p>
        )}

        {!editing && a.checks.length > 0 && (
          <ul className="co-results" data-testid="coding-agent-acceptance-checks">
            {a.checks.map((c) => {
              const shown = checkShown(a, c.id);
              const result = a.results.find((r) => r.id === c.id);
              const shot = result ? screenshotLink(result.evidence, places) : null;
              return (
                <Found key={c.id} shown={shown} label={shown === "pending" ? pendingLabel : t(RESULT_KEY[shown])} testId={`coding-agent-acceptance-check-${c.id}`}>
                  <span>{c.text}</span>
                  {kind(c.evidence, `coding-agent-acceptance-evidence-${c.id}`)}
                  {result && (
                    <span className="k-small" data-testid={`coding-agent-acceptance-found-${c.id}`}>
                      {t("codingAgent.acceptanceCheckerSaid", { evidence: result.evidence })}
                      {shot && <> <a className="k-link" href={shot} target="_blank" rel="noreferrer" data-testid={`coding-agent-acceptance-shot-${c.id}`}>{t("codingAgent.acceptanceOpenScreenshot")}</a></>}
                    </span>
                  )}
                </Found>
              );
            })}
            {deliverable && (
              <Found shown={deliverable.result} label={t(RESULT_KEY[deliverable.result])} testId="coding-agent-acceptance-check-deliverable">
                <span>{t("codingAgent.acceptanceDeliverable")}</span>
                {deliverable.evidence && <span className="k-small">{deliverable.evidence}</span>}
              </Found>
            )}
          </ul>
        )}

        {outside.length > 0 && !editing && (
          <div className="co-in" data-testid="coding-agent-acceptance-outside">
            <Note tone="warn" live={false} title={t("codingAgent.acceptanceOutside")}>
              <ul className="co-names">{outside.map((o, i) => <li key={i} data-testid={`coding-agent-acceptance-outside-${i}`}><span className="k-mono">{o.file}</span> — {o.change}</li>)}</ul>
            </Note>
          </div>
        )}

        {(a.fixRounds > 0 || checkerChip) && !editing && (
          <p className="co-in k-small">
            {a.fixRounds > 0 && <span data-testid="coding-agent-acceptance-fix-rounds">{t("codingAgent.acceptanceFixRounds", { n: a.fixRounds })}</span>} {checkerChip}
          </p>
        )}

        {editing && rows && (
          <div className="co-in co-fold" data-testid="coding-agent-acceptance-editor">
            <p className="k-small">{t("codingAgent.acceptanceEditHint", { max: MAX_CHECKS })}</p>
            <ol className="co-check-rows">
              {rows.map((row, i) => (
                <li key={i}>
                  <Select
                    value={row.evidence} aria-label={t("codingAgent.acceptanceEvidenceLabel", { n: i + 1 })} testId={`coding-agent-acceptance-edit-evidence-${i}`} disabled={saving}
                    onChange={(e) => setRows(rows.map((r, j) => (j === i ? { ...r, evidence: e.target.value as AcceptanceEvidence } : r)))}
                  >{ACCEPTANCE_EVIDENCE.map((k) => <option key={k} value={k}>{t(EVIDENCE_KEY[k])}</option>)}</Select>
                  <Field
                    quiet label={t("codingAgent.acceptanceCheckLabel", { n: i + 1 })} value={row.text} maxLength={MAX_CHECK_TEXT_CHARS} placeholder={t("codingAgent.acceptanceCheckPlaceholder")} testId={`coding-agent-acceptance-edit-text-${i}`} disabled={saving}
                    onChange={(e) => setRows(rows.map((r, j) => (j === i ? { ...r, text: e.target.value } : r)))}
                  />
                  <Button small only kind="quiet" icon="close" disabled={saving} aria-label={t("codingAgent.acceptanceRemoveCheck", { n: i + 1 })} onClick={() => setRows(rows.filter((_, j) => j !== i))} testId={`coding-agent-acceptance-edit-remove-${i}`} />
                </li>
              ))}
            </ol>
            <Button small kind="quiet" icon="add" disabled={saving || rows.length >= MAX_CHECKS} onClick={() => setRows([...rows, { text: "", evidence: "test" }])} testId="coding-agent-acceptance-edit-add">{t("codingAgent.acceptanceAddCheck")}</Button>
            <Buttons>
              <Button busy={saving} onClick={() => void save()} testId="coding-agent-acceptance-edit-save">{t("codingAgent.acceptanceSave")}</Button>
              <Button kind="quiet" disabled={saving} onClick={() => { setRows(null); setError(null); }} testId="coding-agent-acceptance-edit-cancel">{t("codingAgent.acceptanceCancel")}</Button>
            </Buttons>
          </div>
        )}
        {error && <div className="co-in"><Note tone="bad" title={error} testId="coding-agent-acceptance-error" /></div>}
        {editable && !editing && <div className="co-in"><Button small icon="edit" onClick={startEditing} testId="coding-agent-acceptance-edit">{t(a.checks.length ? "codingAgent.acceptanceEdit" : "codingAgent.acceptanceAdd")}</Button></div>}
      </Section>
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
    <div data-testid={`coding-team-task-acceptance-${taskId}`} data-state={a.state}>
      <span className="k-small">{t("codingAgent.acceptanceTitle")} · {t(STATE_KEY[a.state])}</span>
      <ul className="co-results co-in-task">
        {a.checks.map((c) => {
          const shown = checkShown(a, c.id);
          const result = a.results.find((r) => r.id === c.id);
          return (
            <Found key={c.id} shown={shown} label={t(RESULT_KEY[shown])} testId={`coding-team-task-check-${taskId}-${c.id}`}>
              <span>{c.text}</span>
              <span className="k-small">{t(EVIDENCE_KEY[c.evidence])}{result && <> · {t("codingAgent.acceptanceCheckerSaid", { evidence: result.evidence })}</>}</span>
            </Found>
          );
        })}
      </ul>
    </div>
  );
}
