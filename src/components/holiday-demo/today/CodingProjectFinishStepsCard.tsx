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
import { useTr } from "./words";
import { SECRET_SCOPE_RE } from "@/lib/project-secrets-shape";
import { MAX_FINISH_STEP_COMMAND_CHARS, MAX_FINISH_STEP_NAME_CHARS, type FinishStepPlan } from "@/lib/coding-finish-steps";
import { BTN_QUIET, BTN_SECONDARY, FIELD, INSET_SURFACE } from "@/components/coding-agent-ui";
import { finishStepLabel } from "./CodingRunFinishSteps";

interface View {
  /** The owner's switch for every project. */
  on: boolean;
  steps: FinishStepPlan[];
  maxCustom: number;
}

const SETTINGS = "/setup-api/coding-agent/settings";
const INPUT = `${FIELD} w-full font-mono text-[11px]`;

export default function CodingProjectFinishStepsCard({ project }: { project: string }) {
  const tr = useTr();
  const [view, setView] = useState<View | null>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [hidden, setHidden] = useState(false);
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

  return (
    <details
      className={`mt-2 ${INSET_SURFACE} px-3 py-1.5 text-[11px]`}
      data-testid="coding-project-finish-steps"
      onToggle={(e) => { if ((e.currentTarget as HTMLDetailsElement).open && !view) void load(); }}
    >
      <summary className="cursor-pointer select-none flex items-center gap-2 text-[var(--text-muted)]">
        <span className="material-symbols-rounded" style={{ fontSize: 14 }} aria-hidden="true">checklist</span>
        <span className="text-[var(--text-secondary)]">{tr("codingAgent.projectFinishStepsTitle", "Finish steps")}</span>
        {view && (
          <span data-testid="coding-project-finish-steps-count">
            {!view.on
              ? tr("codingAgent.projectFinishStepsOff", "off")
              : view.steps.length === 0
                ? tr("codingAgent.projectFinishStepsNoneShort", "none detected")
                : tr("codingAgent.projectFinishStepsCount", "{n} on", { n: enabled })}
          </span>
        )}
      </summary>
      <div className="mt-2 space-y-2">
        <p className="text-[var(--text-muted)] leading-relaxed">
          {tr(
            "codingAgent.projectFinishStepsHint",
            "Checks the box runs itself after a run says it is done. A failing step goes back to the run once; if it still fails, the run waits for you. A tool this box does not have is skipped.",
          )}
        </p>
        {view && !view.on && (
          <p className="text-amber-300" data-testid="coding-project-finish-steps-off-everywhere">
            {tr("codingAgent.projectFinishStepsOffEverywhere", "Finish steps are switched off for every project in the Coding Agent's Settings.")}
          </p>
        )}
        {!view && !error && <p className="text-[var(--text-muted)]">…</p>}
        {!view && error && (
          <button type="button" onClick={() => void load()} data-testid="coding-project-finish-steps-retry" className={BTN_SECONDARY}>
            <span className="material-symbols-rounded" style={{ fontSize: 14 }} aria-hidden="true">refresh</span>
            {tr("retry", "Retry")}
          </button>
        )}
        {view && view.steps.length === 0 && (
          <p className="text-[var(--text-muted)] italic" data-testid="coding-project-finish-steps-none">
            {tr("codingAgent.projectFinishStepsNone", "Nothing detected in this project. Add a step of your own below.")}
          </p>
        )}
        {view && view.steps.length > 0 && (
          <ul className="space-y-1.5" data-testid="coding-project-finish-steps-list">
            {view.steps.map((step) => {
              const label = finishStepLabel(step, tr);
              return (
                <li key={step.id} data-testid={`coding-project-finish-step-${step.id}`}>
                  <div className="flex items-start gap-2">
                    <input
                      type="checkbox"
                      checked={step.enabled}
                      disabled={busy}
                      onChange={(e) => void save({ steps: { [step.id]: { off: !e.target.checked } } })}
                      aria-label={tr("codingAgent.projectFinishStepsRun", "Run {name}", { name: label })}
                      data-testid={`coding-project-finish-step-toggle-${step.id}`}
                      className="mt-0.5 accent-[var(--coral-bright)]"
                    />
                    <div className="min-w-0 flex-1">
                      <span className="text-[var(--text-primary)]">{label}</span>
                      {step.source !== "detected" && (
                        <span className="text-[var(--text-muted)]"> · {step.source === "custom" ? tr("codingAgent.projectFinishStepsCustom", "your step") : tr("codingAgent.projectFinishStepsBuiltin", "built in")}</span>
                      )}
                      {editing?.id === step.id ? (
                        <div className="mt-1 space-y-1">
                          <input
                            value={editing.command}
                            maxLength={MAX_FINISH_STEP_COMMAND_CHARS}
                            onChange={(e) => setEditing({ id: step.id, command: e.target.value })}
                            aria-label={tr("codingAgent.projectFinishStepsCommand", "Command")}
                            data-testid="coding-project-finish-step-command-input"
                            className={INPUT}
                          />
                          <div className="flex gap-1.5">
                            <button type="button" disabled={busy} onClick={() => void saveEdit()} data-testid="coding-project-finish-step-save" className={BTN_SECONDARY}>
                              {tr("codingAgent.projectFinishStepsSave", "Save")}
                            </button>
                            <button type="button" onClick={() => setEditing(null)} className={BTN_QUIET}>
                              {tr("codingAgent.projectFinishStepsCancel", "Cancel")}
                            </button>
                          </div>
                        </div>
                      ) : (
                        <code className="block font-mono text-[var(--text-muted)] break-all">{step.command}</code>
                      )}
                      {step.detectedCommand && (
                        <span className="block text-[var(--text-muted)]">{tr("codingAgent.projectFinishStepsDetectedAs", "Detected: {command}", { command: step.detectedCommand })}</span>
                      )}
                      {step.source !== "builtin" && editing?.id !== step.id && (
                        <div className="mt-0.5 flex flex-wrap gap-x-3">
                          <button type="button" disabled={busy} onClick={() => setEditing({ id: step.id, command: step.command })} data-testid={`coding-project-finish-step-edit-${step.id}`} className="text-[var(--coral-bright)] hover:underline disabled:opacity-50">
                            {tr("codingAgent.projectFinishStepsEdit", "Edit command")}
                          </button>
                          {step.detectedCommand && (
                            <button type="button" disabled={busy} onClick={() => void save({ steps: { [step.id]: { command: null } } })} data-testid={`coding-project-finish-step-reset-${step.id}`} className="text-[var(--coral-bright)] hover:underline disabled:opacity-50">
                              {tr("codingAgent.projectFinishStepsReset", "Use the detected command")}
                            </button>
                          )}
                          {step.source === "custom" && (
                            <button type="button" disabled={busy} onClick={() => void save({ custom: customList((s) => (s.id === step.id ? null : s)) })} data-testid={`coding-project-finish-step-remove-${step.id}`} className="text-red-300 hover:underline disabled:opacity-50">
                              {tr("codingAgent.projectFinishStepsRemove", "Remove")}
                            </button>
                          )}
                        </div>
                      )}
                    </div>
                  </div>
                </li>
              );
            })}
          </ul>
        )}
        {view && custom.length < view.maxCustom && (
          <div className="space-y-1 pt-1" data-testid="coding-project-finish-steps-add">
            <p className="text-[var(--text-secondary)]">{tr("codingAgent.projectFinishStepsAddTitle", "Add a step of your own")}</p>
            <input
              value={adding.name}
              maxLength={MAX_FINISH_STEP_NAME_CHARS}
              onChange={(e) => setAdding((a) => ({ ...a, name: e.target.value }))}
              placeholder={tr("codingAgent.projectFinishStepsName", "Name")}
              aria-label={tr("codingAgent.projectFinishStepsName", "Name")}
              data-testid="coding-project-finish-steps-add-name"
              className={INPUT.replace("font-mono ", "")}
            />
            <input
              value={adding.command}
              maxLength={MAX_FINISH_STEP_COMMAND_CHARS}
              onChange={(e) => setAdding((a) => ({ ...a, command: e.target.value }))}
              placeholder={tr("codingAgent.projectFinishStepsCommand", "Command")}
              aria-label={tr("codingAgent.projectFinishStepsCommand", "Command")}
              data-testid="coding-project-finish-steps-add-command"
              className={INPUT}
            />
            <button
              type="button"
              disabled={busy || !adding.name.trim() || !adding.command.trim()}
              onClick={() => void add()}
              data-testid="coding-project-finish-steps-add-button"
              className={BTN_SECONDARY}
            >
              <span className="material-symbols-rounded" style={{ fontSize: 14 }} aria-hidden="true">add</span>
              {tr("codingAgent.projectFinishStepsAdd", "Add step")}
            </button>
          </div>
        )}
        {error && view && <p className="text-red-300" role="alert" data-testid="coding-project-finish-steps-error">{error}</p>}
      </div>
    </details>
  );
}
