"use client";

/**
 * A project's FINISH STEPS on its page (src/lib/coding-finish-steps.ts): the
 * checks the box runs itself once a single run says it is done — what it
 * detected in this folder (lint, tests, typecheck/build), the owner's edits to
 * those commands, steps switched off, the owner's own steps, and the built-in
 * commit-identity check.
 *
 * Read and written through the coding settings door
 * (/setup-api/coding-agent/settings, `?project=` and `projectFinishSteps`),
 * where every other coding setting lives. Folded to one line, and read only
 * when unfolded: detection looks at the folder.
 */

import { useCallback, useRef, useState } from "react";
import { useTr } from "@/lib/i18n-floor";
import { SECRET_SCOPE_RE } from "@/lib/project-secrets-shape";
import { MAX_FINISH_STEP_COMMAND_CHARS, MAX_FINISH_STEP_NAME_CHARS, type FinishStepPlan } from "@/lib/coding-finish-steps";
import { Button, Buttons, Check, Field, Fold, Note, Status } from "./kit";
import { finishStepLabel } from "./CodingRunFinishSteps";

interface View {
  /** The owner's switch for every project. */
  on: boolean;
  steps: FinishStepPlan[];
  maxCustom: number;
}

const SETTINGS = "/setup-api/coding-agent/settings";

export default function CodingProjectFinishStepsCard({ project }: { project: string }) {
  const tr = useTr();
  const [view, setView] = useState<View | null>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [hidden, setHidden] = useState(false);
  const [open, setOpen] = useState(false);
  const [editing, setEditing] = useState<{ id: string; command: string } | null>(null);
  const [adding, setAdding] = useState({ name: "", command: "" });
  // A read that started for another project must not paint over this one.
  const scope = useRef(0);

  const take = (data: unknown): boolean => {
    const s = data as { finishSteps?: unknown; projectFinishSteps?: { steps?: unknown; maxCustom?: unknown } } | null;
    const steps = s?.projectFinishSteps?.steps;
    if (!Array.isArray(steps)) return false;
    setView({ on: s?.finishSteps !== false, steps: steps as FinishStepPlan[], maxCustom: typeof s?.projectFinishSteps?.maxCustom === "number" ? s.projectFinishSteps.maxCustom : 8 });
    return true;
  };

  const load = useCallback(async () => {
    const mine = ++scope.current;
    try {
      const res = await fetch(`${SETTINGS}?project=${encodeURIComponent(project)}`, { cache: "no-store" });
      if (mine !== scope.current) return;
      // A second ClawBox user has no say in the owner's coding settings.
      if (res.status === 403) { setHidden(true); return; }
      // The body first, then the check: a slow read must not paint over a newer one.
      const data: unknown = res.ok ? await res.json().catch(() => null) : null;
      if (mine !== scope.current) return;
      if (!take(data)) {
        setError(tr("codingAgent.projectFinishStepsLoadFailed", "Could not read this project's finish steps."));
        return;
      }
      setError(null);
    } catch {
      if (mine === scope.current) setError(tr("codingAgent.projectFinishStepsLoadFailed", "Could not read this project's finish steps."));
    }
  }, [project, tr]);

  const save = async (change: Record<string, unknown>): Promise<boolean> => {
    setBusy(true);
    setError(null);
    try {
      const res = await fetch(SETTINGS, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ projectFinishSteps: { project, ...change } }),
      });
      const data = await res.json().catch(() => null) as { error?: unknown; settings?: unknown } | null;
      if (!res.ok || !take(data?.settings)) {
        setError(typeof data?.error === "string" && data.error ? data.error : tr("codingAgent.projectFinishStepsSaveFailed", "The change could not be saved."));
        return false;
      }
      return true;
    } catch {
      setError(tr("codingAgent.projectFinishStepsSaveFailed", "The change could not be saved."));
      return false;
    } finally {
      setBusy(false);
    }
  };

  const custom = (view?.steps ?? []).filter((s) => s.source === "custom");
  /** The custom list as the route takes it whole, with one step changed, added or left out. */
  const customList = (map: (s: FinishStepPlan) => FinishStepPlan | null) =>
    custom.map(map).filter((s): s is FinishStepPlan => s !== null).map((s) => ({ id: s.id, name: s.name, command: s.command, off: !s.enabled }));

  const saveEdit = async () => {
    if (!editing) return;
    const step = view?.steps.find((s) => s.id === editing.id);
    if (!step) return;
    const command = editing.command.trim();
    const ok = step.source === "custom"
      ? await save({ custom: customList((s) => (s.id === step.id ? { ...s, command } : s)) })
      : await save({ steps: { [step.id]: { command: command && command !== (step.detectedCommand ?? step.command) ? command : null } } });
    if (ok) setEditing(null);
  };

  const add = async () => {
    const name = adding.name.trim();
    const command = adding.command.trim();
    if (!name || !command) return;
    if (await save({ custom: [...customList((s) => s), { name, command }] })) setAdding({ name: "", command: "" });
  };

  if (!SECRET_SCOPE_RE.test(project) || hidden) return null;
  const enabled = view?.steps.filter((s) => s.enabled).length ?? 0;
  const count = view && (!view.on
    ? tr("codingAgent.projectFinishStepsOff", "off")
    : view.steps.length === 0 ? tr("codingAgent.projectFinishStepsNoneShort", "none detected") : tr("codingAgent.projectFinishStepsCount", "{n} on", { n: enabled }));

  return (
    <Fold
      icon="checklist" title={tr("codingAgent.projectFinishStepsTitle", "Finish steps")} testId="coding-project-finish-steps" buttonTestId="coding-project-finish-steps-open"
      about={count ? <span data-testid="coding-project-finish-steps-count">{count}</span> : tr("codingAgent.app.checksAbout", "What the box checks by itself after a task")}
      open={open} onToggle={(next) => { setOpen(next); if (next && !view) void load(); }}
    >
      <div className="co-fold">
        <p className="k-small">{tr("codingAgent.projectFinishStepsHint", "Checks the box runs itself after a run says it is done.")}</p>
        {view && !view.on && <Note tone="warn" live={false} testId="coding-project-finish-steps-off-everywhere">{tr("codingAgent.projectFinishStepsOffEverywhere", "Finish steps are switched off for every project in the Coding Agent's Settings.")}</Note>}
        {!view && !error && <Status tone="busy">{tr("codingAgent.app.reading", "Reading…")}</Status>}
        {view && view.steps.length === 0 && <p className="k-small" data-testid="coding-project-finish-steps-none">{tr("codingAgent.projectFinishStepsNone", "Nothing detected in this project. Add a step of your own below.")}</p>}
        {view && view.steps.length > 0 && (
          <ul className="co-checks" data-testid="coding-project-finish-steps-list">
            {view.steps.map((step) => {
              const label = finishStepLabel(step, tr);
              return (
                <li key={step.id} data-testid={`coding-project-finish-step-${step.id}`}>
                  <Check
                    on={step.enabled} disabled={busy} onChange={(on) => void save({ steps: { [step.id]: { off: !on } } })} testId={`coding-project-finish-step-toggle-${step.id}`}
                    label={<><span className="k-sr">{tr("codingAgent.projectFinishStepsRun", "Run {name}", { name: label })}</span><span aria-hidden="true">{label}</span></>}
                    help={<>
                      {step.source !== "detected" && <>{step.source === "custom" ? tr("codingAgent.projectFinishStepsCustom", "your step") : tr("codingAgent.projectFinishStepsBuiltin", "built in")} · </>}
                      <code className="k-mono">{step.command}</code>
                      {step.detectedCommand && <span className="co-line2">{tr("codingAgent.projectFinishStepsDetectedAs", "Detected: {command}", { command: step.detectedCommand })}</span>}
                    </>}
                  />
                  {editing?.id === step.id ? (
                    <div className="co-edit">
                      <Field quiet label={tr("codingAgent.projectFinishStepsCommand", "Command")} value={editing.command} maxLength={MAX_FINISH_STEP_COMMAND_CHARS} onChange={(e) => setEditing({ id: step.id, command: e.target.value })} testId="coding-project-finish-step-command-input" />
                      <Buttons>
                        <Button small busy={busy} onClick={() => void saveEdit()} testId="coding-project-finish-step-save">{tr("codingAgent.projectFinishStepsSave", "Save")}</Button>
                        <Button small kind="quiet" onClick={() => setEditing(null)}>{tr("codingAgent.projectFinishStepsCancel", "Cancel")}</Button>
                      </Buttons>
                    </div>
                  ) : step.source !== "builtin" && (
                    <div className="co-refs co-edit">
                      <Button small kind="quiet" icon="edit" disabled={busy} onClick={() => setEditing({ id: step.id, command: step.command })} testId={`coding-project-finish-step-edit-${step.id}`}>{tr("codingAgent.projectFinishStepsEdit", "Edit command")}</Button>
                      {step.detectedCommand && <Button small kind="quiet" icon="undo" disabled={busy} onClick={() => void save({ steps: { [step.id]: { command: null } } })} testId={`coding-project-finish-step-reset-${step.id}`}>{tr("codingAgent.projectFinishStepsReset", "Use the detected command")}</Button>}
                      {step.source === "custom" && <Button small kind="quiet" icon="close" disabled={busy} onClick={() => void save({ custom: customList((s) => (s.id === step.id ? null : s)) })} testId={`coding-project-finish-step-remove-${step.id}`}>{tr("codingAgent.projectFinishStepsRemove", "Remove")}</Button>}
                    </div>
                  )}
                </li>
              );
            })}
          </ul>
        )}
        {view && custom.length < view.maxCustom && (
          <form className="co-add" data-testid="coding-project-finish-steps-add" onSubmit={(e) => { e.preventDefault(); void add(); }}>
            <strong>{tr("codingAgent.projectFinishStepsAddTitle", "Add a step of your own")}</strong>
            <Field label={tr("codingAgent.projectFinishStepsName", "Name")} value={adding.name} maxLength={MAX_FINISH_STEP_NAME_CHARS} onChange={(e) => setAdding((x) => ({ ...x, name: e.target.value }))} testId="coding-project-finish-steps-add-name" />
            <Field label={tr("codingAgent.projectFinishStepsCommand", "Command")} value={adding.command} maxLength={MAX_FINISH_STEP_COMMAND_CHARS} onChange={(e) => setAdding((x) => ({ ...x, command: e.target.value }))} testId="coding-project-finish-steps-add-command" />
            <Button type="submit" small icon="add" busy={busy} disabled={!adding.name.trim() || !adding.command.trim()} testId="coding-project-finish-steps-add-button">{tr("codingAgent.projectFinishStepsAdd", "Add step")}</Button>
          </form>
        )}
        {error && <Note tone="bad" title={error} testId="coding-project-finish-steps-error" action={!view && <Button small icon="refresh" onClick={() => void load()} testId="coding-project-finish-steps-retry">{tr("retry", "Retry")}</Button>} />}
      </div>
    </Fold>
  );
}
