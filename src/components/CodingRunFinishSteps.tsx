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

import { useTr } from "@/lib/i18n-floor";
import { FINISH_STEP_PENDING_REASON, finishStepKind, type FinishStepOutcome, type FinishStepsRecord } from "@/lib/coding-finish-steps";
import { Fold, Icon, Section, Status } from "./kit";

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

const RESULT_ICON: Readonly<Record<FinishStepOutcome["result"], { icon: string; tone?: "good" | "warn" | "bad" }>> = {
  pass: { icon: "check_circle", tone: "good" },
  fail: { icon: "cancel", tone: "bad" },
  not_judged: { icon: "help", tone: "warn" },
  skipped: { icon: "skip_next" },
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
    <div data-testid="coding-run-finish-steps" data-state={state}>
      <Section title={tr("codingAgent.finishStepsTitle", "Finish steps")} action={verdict && <Status tone={state === "passed" ? "good" : "warn"} testId="coding-run-finish-steps-verdict">{verdict}</Status>}>
        <ul className="co-results" data-testid="coding-run-finish-steps-list">
          {record.steps.map((step) => {
            const look = RESULT_ICON[step.result];
            return (
              <li key={step.id} data-testid={`coding-run-finish-step-${step.id}`} data-result={step.result} data-tone={look.tone}>
                <Icon name={look.icon} />
                <div>
                  <span><strong>{finishStepLabel(step, tr)}</strong> <span className="co-result">{result(step.result)}</span>
                    {/* Under half a second is no time worth a number (the identity look, a skip). */}
                    {step.durationMs >= 500 && <span className="k-small"> · {tr("codingAgent.finishStepSeconds", "{seconds} s", { seconds: Math.round(step.durationMs / 1000) })}</span>}
                  </span>
                  {step.reason && <span className="k-small">{step.reason}</span>}
                  <code className="k-mono k-small">{step.command}</code>
                  {step.output && <Fold plain keep title={tr("codingAgent.finishStepOutput", "Output")}><pre className="co-out" data-testid={`coding-run-finish-step-output-${step.id}`}>{step.output}</pre></Fold>}
                </div>
              </li>
            );
          })}
        </ul>
      </Section>
    </div>
  );
}
