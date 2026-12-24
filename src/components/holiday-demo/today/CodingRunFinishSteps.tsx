"use client";

/**
 * A run's FINISH STEPS on its page (src/lib/coding-finish-steps.ts): the
 * project's own checks the box ran once the agent said it was done — each
 * step with its command, what it did (passed, failed, not judged, skipped and
 * why), how long it took and the tail of its output — and the verdict, which
 * is advisory: a failing step never held the run back.
 *
 * Drawn only for a run the steps ran for; a project with nothing detected has
 * no card, as before. The reasons are the box's own English sentences, shown
 * as they are, like a deliverable's "what is missing".
 */

import { useTr } from "./words";
import { FINISH_STEP_PENDING_REASON, finishStepKind, type FinishStepOutcome, type FinishStepsRecord } from "@/lib/coding-finish-steps";
import { CARD_SURFACE, SECTION_LABEL } from "@/components/coding-agent-ui";

type Tr = ReturnType<typeof useTr>;

/** English floors for the kinds the box names, keyed like the translations. */
const KIND_FLOOR: Readonly<Record<string, string>> = {
  lint: "Lint", format: "Format", vet: "Vet", tests: "Tests", typecheck: "Typecheck", build: "Build", check: "Check", identity: "Commit identity",
};

/** A step's name in the owner's language: the kind translated, the tool after it as detected; an owner's own step by its own name. */
export function finishStepLabel(step: Pick<FinishStepOutcome, "id" | "name">, tr: Tr): string {
  const kind = finishStepKind(step.id);
  if (!kind) return step.name;
  const tool = /\(([^)]*)\)\s*$/.exec(step.name)?.[1];
  const word = tr(`codingAgent.finishStepKind.${kind}`, KIND_FLOOR[kind] ?? step.name);
  return tool ? `${word} (${tool})` : word;
}

const RESULT_ICON: Readonly<Record<FinishStepOutcome["result"], { icon: string; tone: string }>> = {
  pass: { icon: "check_circle", tone: "text-emerald-400" },
  fail: { icon: "error", tone: "text-red-300" },
  not_judged: { icon: "help", tone: "text-amber-300/90" },
  skipped: { icon: "skip_next", tone: "text-[var(--text-muted)]" },
};

export default function CodingRunFinishSteps({ record }: { record: FinishStepsRecord }) {
  const tr = useTr();
  // "Passed" only once every step has its result and one of them passed: a
  // round still running says nothing yet, and one with no pass and no fail
  // (a missing tool, nothing to check) was not judged.
  const state = record.verdict === "failed" ? "failed"
    : record.steps.some((s) => s.reason === FINISH_STEP_PENDING_REASON) ? "running"
      : record.steps.some((s) => s.result === "pass") ? "passed" : "not_judged";
  const verdict = state === "passed"
    ? tr("codingAgent.finishStepsVerdictPassed", "Passed")
    : state === "failed" ? tr("codingAgent.finishStepsVerdictFailed", "A step failed — advisory: the run is not held to it")
      : state === "not_judged" ? tr("codingAgent.finishStepResultNotJudged", "Not judged") : null;
  const result = (r: FinishStepOutcome["result"]) => r === "pass"
    ? tr("codingAgent.finishStepResultPass", "Passed")
    : r === "fail" ? tr("codingAgent.finishStepResultFail", "Failed")
      : r === "not_judged" ? tr("codingAgent.finishStepResultNotJudged", "Not judged")
        : tr("codingAgent.finishStepResultSkipped", "Skipped");

  return (
    <div className={`mt-3 ${CARD_SURFACE} px-4 py-3`} data-testid="coding-run-finish-steps" data-state={state}>
      <p className={SECTION_LABEL}>{tr("codingAgent.finishStepsTitle", "Finish steps")}</p>
      {verdict && (
        <p
          className={`mt-1.5 text-xs break-words ${state === "failed" ? "text-amber-300/90" : "text-[var(--text-secondary)]"}`}
          data-testid="coding-run-finish-steps-verdict"
        >
          {verdict}
        </p>
      )}
      <ul className="mt-2 space-y-2" data-testid="coding-run-finish-steps-list">
        {record.steps.map((step) => {
          const look = RESULT_ICON[step.result];
          return (
            <li key={step.id} className="text-[11px]" data-testid={`coding-run-finish-step-${step.id}`} data-result={step.result}>
              <div className="flex items-start gap-1.5">
                <span className={`material-symbols-rounded shrink-0 ${look.tone}`} style={{ fontSize: 14 }} aria-hidden="true">{look.icon}</span>
                <div className="min-w-0 flex-1">
                  <div className="flex flex-wrap items-baseline gap-x-2">
                    <span className="font-medium text-[var(--text-primary)]">{finishStepLabel(step, tr)}</span>
                    <span className={look.tone}>{result(step.result)}</span>
                    {/* Under half a second is no time worth a number (the identity look, a skip). */}
                    {step.durationMs >= 500 && (
                      <span className="text-[var(--text-muted)]">{tr("codingAgent.finishStepSeconds", "{seconds} s", { seconds: Math.round(step.durationMs / 1000) })}</span>
                    )}
                  </div>
                  <code className="block font-mono text-[var(--text-muted)] break-all">{step.command}</code>
                  {step.reason && <p className="text-[var(--text-secondary)] break-words">{step.reason}</p>}
                  {step.output && (
                    <details className="mt-1">
                      <summary className="cursor-pointer select-none text-[var(--text-muted)]">{tr("codingAgent.finishStepOutput", "Output")}</summary>
                      <pre className="mt-1 max-h-48 overflow-auto whitespace-pre-wrap break-words font-mono text-[10px] leading-relaxed text-[var(--text-secondary)]" data-testid={`coding-run-finish-step-output-${step.id}`}>{step.output}</pre>
                    </details>
                  )}
                </div>
              </div>
            </li>
          );
        })}
      </ul>
    </div>
  );
}
