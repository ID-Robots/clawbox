"use client";

/**
 * A run's FINISH STEPS on its page (src/lib/coding-finish-steps.ts): the
 * project's own checks the box ran once the agent said it was done — each
 * step with its command, what it did (passed, failed, skipped and why), how
 * long it took and the tail of its output — and the verdict: passed, handed
 * back to the run once, or waiting for the owner.
 *
 * Drawn only for a run the steps ran for; a project with nothing detected has
 * no card, as before. The reasons are the box's own English sentences, shown
 * as they are, like a deliverable's "what is missing".
 */

import { useTr } from "@/lib/i18n-floor";
import { finishStepKind, type FinishStepOutcome, type FinishStepsRecord } from "@/lib/coding-finish-steps";
import { CARD_SURFACE, SECTION_LABEL } from "./coding-agent-ui";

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
  skipped: { icon: "skip_next", tone: "text-[var(--text-muted)]" },
  preexisting: { icon: "history", tone: "text-amber-300/90" },
};

export default function CodingRunFinishSteps({ record }: { record: FinishStepsRecord }) {
  const tr = useTr();
  const verdict = record.verdict === "passed"
    ? tr("codingAgent.finishStepsVerdictPassed", "Passed")
    : record.verdict === "handed_back"
      ? tr("codingAgent.finishStepsVerdictHandedBack", "A step failed — handed back to the run to fix")
      : tr("codingAgent.finishStepsVerdictNeedsOwner", "Still failing — the run needs you");
  const result = (r: FinishStepOutcome["result"]) => r === "pass"
    ? tr("codingAgent.finishStepResultPass", "Passed")
    : r === "fail" ? tr("codingAgent.finishStepResultFail", "Failed")
      : r === "preexisting" ? tr("codingAgent.finishStepResultPreexisting", "Failed before the run too")
        : tr("codingAgent.finishStepResultSkipped", "Skipped");

  return (
    <div className={`mt-3 ${CARD_SURFACE} px-4 py-3`} data-testid="coding-run-finish-steps" data-state={record.verdict}>
      <p className={SECTION_LABEL}>{tr("codingAgent.finishStepsTitle", "Finish steps")}</p>
      <p
        className={`mt-1.5 text-xs break-words ${record.verdict === "passed" ? "text-[var(--text-secondary)]" : "text-amber-300/90"}`}
        data-testid="coding-run-finish-steps-verdict"
      >
        {verdict}
        {record.handedBack && record.verdict !== "handed_back" && (
          <span className="text-[var(--text-muted)]"> · {tr("codingAgent.finishStepsHandedBackOnce", "the run had one go at a failing step")}</span>
        )}
      </p>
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
