"use client";

import { useState } from "react";
import { useT } from "@/lib/i18n";
import { ALLOW_RULE_REFUSAL_KEYS, isAllowRuleRefusal } from "@/lib/coding-permission-rules";
import { saidBy } from "@/lib/failure-words";
import { type RunInputs } from "./CodingTaskDialog";
import { Button, Buttons, Icon, Note, Section, Status } from "./kit";

/**
 * The "Not allowed" panel on a run's page — and the one place the owner can
 * answer a refusal.
 *
 * A delegated run is headless: Claude Code cannot ask, so anything outside the
 * list it was started with is refused outright and lands here. Until now that
 * was the whole story — the owner read the refusal and the next run met it
 * again. Each entry that CAN be answered now carries a button that saves the
 * narrowest permission rule covering it (the server derives it; see
 * `suggestAllowRule` in @/lib/coding-agent), behind one confirmation that
 * shows the exact rule first.
 *
 * A rule saved here is a STANDING permission, not a one-off, which is why the
 * button is two taps and shows the rule verbatim before saving it. The list it
 * joins is in Settings → Coding Agent, with a Remove beside every row.
 *
 * A refusal with no rule to offer says why instead of showing a button that
 * could not work: a path this box keeps every run out of can never be opened
 * by an allow rule, because a deny rule outranks an allow rule in Claude Code.
 *
 * Its own component rather than more of CodingAgentApp: this is the only part
 * of the run page that WRITES a setting, and it is the part with a state
 * machine (armed → saving → saved) worth testing on its own.
 */

/** One refused action, as the run record carries it. */
export interface RunDenial {
  /** What was refused, in the owner's words: "Read: /home/…/notes.md". */
  text: string;
  /** The narrowest rule that would allow it, or null when there is none. */
  rule: string | null;
  /** Why there is no rule, when there was a candidate to judge. */
  refusal: string | null;
}

/**
 * The entries to draw, from whichever of the two lists the record has.
 *
 * `denials` is the structured list; `deniedActions` is the strings a record
 * written before it existed still carries. The fallback deliberately offers no
 * button: deriving a rule by re-parsing "Read: /home/…" in the browser would be
 * guessing at what the tool was pointed at, and a button that widens a standing
 * permission is the last thing that may guess.
 */
export function denialRows(denials?: RunDenial[], deniedActions?: string[]): RunDenial[] {
  if (denials && denials.length > 0) return denials;
  return (deniedActions ?? []).map((text) => ({ text, rule: null, refusal: null }));
}

export default function CodingRunDenials({
  runId,
  inputs,
  denials,
  deniedActions,
  resumable,
  onAllowed,
  onResume,
}: {
  runId: string;
  /** Where this run's readable inputs are, so a refusal can say where a file
   *  the run needed should have been put. Absent on a record written before
   *  the hand-over existed, and then the note is left off entirely. */
  inputs?: RunInputs | null;
  denials?: RunDenial[];
  deniedActions?: string[];
  /** True when this run can be resumed in place — only a paused run can. */
  resumable: boolean;
  /** A rule was saved. The host refreshes anything that lists the rules. */
  onAllowed?: (rule: string) => void;
  /** Resume this run, so it carries on with the permission just granted. */
  onResume?: () => void;
}) {
  const { t } = useT();
  const rows = denialRows(denials, deniedActions);
  /**
   * Which ROW is showing its confirmation, by index — not which rule.
   *
   * Two refusals in one folder derive the SAME rule text (that is the point of
   * deriving the folder), so keying this by the rule armed both rows at once
   * and put two confirmation panels on screen for one decision.
   */
  const [armed, setArmed] = useState<number | null>(null);
  /** Rules saved from this panel, so a row can say so without a reload. */
  const [saved, setSaved] = useState<string[]>([]);
  const [busy, setBusy] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);

  if (rows.length === 0) return null;

  const save = async (rule: string) => {
    setBusy(rule);
    setError(null);
    try {
      const res = await fetch("/setup-api/coding-agent/permissions", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ rule }),
      });
      if (!res.ok) {
        // The route answers a rule-level `code` beside its sentence. Prefer
        // the code: it is worded in the owner's own language here, while the
        // sentence is the server's English.
        const data = await res.json().catch(() => null) as { error?: string; code?: string } | null;
        throw new Error(
          isAllowRuleRefusal(data?.code)
            ? t(ALLOW_RULE_REFUSAL_KEYS[data.code])
            : (data?.error || t("codingAgent.allowFailed")),
        );
      }
      setSaved((prev) => (prev.includes(rule) ? prev : [...prev, rule]));
      setArmed(null);
      onAllowed?.(rule);
    } catch (err) {
      setError(saidBy(err, t("codingAgent.allowFailed")));
    } finally {
      setBusy(null);
    }
  };

  return (
    <div className="co-page" data-testid="coding-agent-denied">
      <Section title={t("codingAgent.app.refusedTitle")} about={t("codingAgent.app.refusedAbout")}>
        <ul className="co-results">
          {rows.map((row, i) => {
            // Saved is keyed by the RULE, and deliberately: when one rule covers two refusals, allowing it answers both.
            const isSaved = row.rule !== null && saved.includes(row.rule);
            const isArmed = row.rule !== null && armed === i;
            // A refusal only gets a sentence when there was a candidate rule to judge. `protected` (a credential store, this box's
            // state) gets the short note; every other code gets the validator's own wording. An older record gets nothing.
            const refusalKey = isAllowRuleRefusal(row.refusal) ? (row.refusal === "protected" ? "codingAgent.allowProtected" : ALLOW_RULE_REFUSAL_KEYS[row.refusal]) : null;
            return (
              <li key={`${row.text}-${i}`} data-testid="coding-agent-denied-row">
                <Icon name={isSaved ? "check_circle" : "block"} />
                <div>
                  <span className="k-mono">{row.text}</span>
                  {row.rule === null && refusalKey !== null && <span className="k-small" data-testid="coding-agent-denied-protected">{t(refusalKey)}</span>}
                  {/* The question shows the rule VERBATIM: it is what will be stored and what the tool will be started with. */}
                  {isArmed && (
                    <div className="co-ask-here" role="group" aria-label={t("codingAgent.allowConfirmTitle")} data-testid="coding-agent-allow-confirm">
                      <strong>{t("codingAgent.allowConfirmTitle")}</strong>
                      <code className="k-mono">{row.rule}</code>
                      <span className="k-small">{t("codingAgent.allowConfirmHint")}</span>
                      <Buttons>
                        <Button small busy={busy !== null} onClick={() => void save(row.rule as string)} testId={`coding-agent-allow-save-${runId}-${i}`}>{t("codingAgent.allowSave")}</Button>
                        <Button small kind="quiet" disabled={busy !== null} onClick={() => setArmed(null)} testId={`coding-agent-allow-cancel-${runId}-${i}`}>{t("codingAgent.allowCancel")}</Button>
                      </Buttons>
                    </div>
                  )}
                  {isSaved && <Status tone="good" live testId="coding-agent-allow-saved">{t("codingAgent.allowSaved")}</Status>}
                </div>
                {row.rule !== null && !isSaved && !isArmed && <Button small onClick={() => { setError(null); setArmed(i); }} testId={`coding-agent-allow-${runId}-${i}`}>{t("codingAgent.allowNextTime")}</Button>}
              </li>
            );
          })}
        </ul>
        {error && <div className="co-in"><Note tone="bad" title={error} testId="coding-agent-allow-error" /></div>}
        {/* ONE Resume for the run, under the whole list: it is about the run and not about the refusal. Only a PAUSED run can carry
            on in place, and the permission just granted is of no use to THIS run until it does. */}
        {resumable && saved.length > 0 && (
          <div className="co-in"><Note live={false} action={<Button small icon="play_arrow" onClick={() => onResume?.()} testId={`coding-agent-allow-resume-${runId}`}>{t("codingAgent.resume")}</Button>}>{t("codingAgent.allowResumeHint")}</Note></div>
        )}
        {/* Where a file a run may read actually lives: a file the assistant left in its own media folder no rule can ever open. */}
        {inputs?.dir && inputs?.shared && <p className="co-in k-small" data-testid="coding-agent-denied-inputs">{t("codingAgent.deniedInputs", { folder: inputs.dir, shared: inputs.shared })}</p>}
      </Section>
    </div>
  );
}
