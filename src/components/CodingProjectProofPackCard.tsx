"use client";

/**
 * A project's PROOF PACK settings on its page (src/lib/coding-proof-pack.ts):
 * what its pull requests carry of each run's pack (the safe summary by
 * default, the detailed public part, or nothing — never more than the
 * public-safe part), whether the box takes screenshots of the pages a change
 * touched, and the project's own proof command with its time limit.
 *
 * Read and written through the coding settings door
 * (/setup-api/coding-agent/settings, `?project=&kind=` and `projectProofPack`),
 * where every other coding setting lives. The kind goes with the name: a code
 * project and a folder project can have the same one, and settings of their own. Folded to one line and read only
 * when unfolded. The choices are buttons; the command and its time limit take
 * fields only after the owner taps Change (coding-agent-no-inputs.test.tsx
 * names that exception).
 */

import { useCallback, useRef, useState } from "react";
import { useTr } from "@/lib/i18n-floor";
import { SECRET_SCOPE_RE } from "@/lib/project-secrets-shape";
import {
  DEFAULT_PROOF_TIMEOUT_SEC,
  isProofPublishMode,
  MAX_PROOF_TIMEOUT_SEC,
  MIN_PROOF_TIMEOUT_SEC,
  PROOF_PUBLISH_MODES,
  type ProofPublishMode,
} from "@/lib/coding-proof-pack";
import { MAX_FINISH_STEP_COMMAND_CHARS } from "@/lib/coding-finish-steps";
import { BTN_QUIET, BTN_SECONDARY, FIELD, INSET_SURFACE, SEGMENTED_TRACK, SEGMENT_OFF, SEGMENT_ON } from "./coding-agent-ui";

interface View {
  publish: ProofPublishMode;
  screens: boolean;
  command: string | null;
  timeoutSec: number;
  minTimeoutSec: number;
  maxTimeoutSec: number;
  maxCommandChars: number;
}

const SETTINGS = "/setup-api/coding-agent/settings";
const INPUT = `${FIELD} w-full font-mono text-[11px]`;

function num(value: unknown, fallback: number): number {
  return typeof value === "number" && Number.isFinite(value) ? value : fallback;
}

export default function CodingProjectProofPackCard({ project, kind }: { project: string; kind: "codeProject" | "folder" }) {
  const tr = useTr();
  const [view, setView] = useState<View | null>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [hidden, setHidden] = useState(false);
  const [editing, setEditing] = useState<{ command: string; timeout: string } | null>(null);
  // A read that started for another project must not paint over this one.
  const scope = useRef(0);

  const take = (data: unknown): boolean => {
    const p = (data as { projectProofPack?: Record<string, unknown> } | null)?.projectProofPack;
    if (!p || typeof p !== "object" || !isProofPublishMode(p.publish)) return false;
    setView({
      publish: p.publish,
      screens: p.screens !== false,
      command: typeof p.command === "string" && p.command ? p.command : null,
      timeoutSec: num(p.timeoutSec, DEFAULT_PROOF_TIMEOUT_SEC),
      minTimeoutSec: num(p.minTimeoutSec, MIN_PROOF_TIMEOUT_SEC),
      maxTimeoutSec: num(p.maxTimeoutSec, MAX_PROOF_TIMEOUT_SEC),
      maxCommandChars: num(p.maxCommandChars, MAX_FINISH_STEP_COMMAND_CHARS),
    });
    return true;
  };

  const load = useCallback(async () => {
    const mine = ++scope.current;
    try {
      const res = await fetch(`${SETTINGS}?project=${encodeURIComponent(project)}&kind=${kind}`, { cache: "no-store" });
      if (mine !== scope.current) return;
      // A second ClawBox user has no say in the owner's coding settings.
      if (res.status === 403) { setHidden(true); return; }
      const data: unknown = res.ok ? await res.json().catch(() => null) : null;
      if (mine !== scope.current) return;
      if (!take(data)) {
        setError(tr("codingAgent.projectProof.loadFailed", "Could not read this project's proof pack settings."));
        return;
      }
      setError(null);
    } catch {
      if (mine === scope.current) setError(tr("codingAgent.projectProof.loadFailed", "Could not read this project's proof pack settings."));
    }
  }, [project, kind, tr]);

  const save = async (change: Record<string, unknown>): Promise<boolean> => {
    setBusy(true);
    setError(null);
    try {
      const res = await fetch(SETTINGS, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ projectProofPack: { project, kind, ...change } }),
      });
      const data = await res.json().catch(() => null) as { error?: unknown; settings?: unknown } | null;
      if (!res.ok || !take(data?.settings)) {
        setError(typeof data?.error === "string" && data.error ? data.error : tr("codingAgent.projectProof.saveFailed", "The change could not be saved."));
        return false;
      }
      return true;
    } catch {
      setError(tr("codingAgent.projectProof.saveFailed", "The change could not be saved."));
      return false;
    } finally {
      setBusy(false);
    }
  };

  const saveEdit = async () => {
    if (!editing || !view) return;
    const change: Record<string, unknown> = {};
    const command = editing.command.trim();
    if ((command || null) !== view.command) change.command = command || null;
    const timeout = editing.timeout.trim();
    // The box refuses a time limit out of range in its own words.
    if (timeout && timeout !== String(view.timeoutSec)) change.timeoutSec = /^\d+$/.test(timeout) ? Number(timeout) : timeout;
    if (Object.keys(change).length === 0 || await save(change)) setEditing(null);
  };

  if (!SECRET_SCOPE_RE.test(project) || hidden) return null;

  const publishWord = (mode: ProofPublishMode) => mode === "summary"
    ? tr("codingAgent.projectProof.publishSummary", "Safe summary")
    : mode === "detailed" ? tr("codingAgent.projectProof.publishDetailed", "Detailed")
      : tr("codingAgent.projectProof.publishNone", "Nothing");

  return (
    <details
      className={`mt-2 ${INSET_SURFACE} px-3 py-1.5 text-[11px]`}
      data-testid="coding-project-proof-pack"
      onToggle={(e) => { if ((e.currentTarget as HTMLDetailsElement).open && !view) void load(); }}
    >
      <summary className="cursor-pointer select-none flex items-center gap-2 text-[var(--text-muted)]">
        <span className="material-symbols-rounded" style={{ fontSize: 14 }} aria-hidden="true">verified</span>
        <span className="text-[var(--text-secondary)]">{tr("codingAgent.projectProof.title", "Proof pack")}</span>
        {view && (
          <span data-testid="coding-project-proof-pack-state">
            {publishWord(view.publish)}
            {" · "}
            {view.screens ? tr("codingAgent.projectProof.screensOn", "screenshots on") : tr("codingAgent.projectProof.screensOff", "screenshots off")}
          </span>
        )}
      </summary>
      <div className="mt-2 space-y-2.5">
        <p className="text-[var(--text-muted)] leading-relaxed">
          {tr(
            "codingAgent.projectProof.hint",
            "What the box keeps of every finished run here, on the run's page: the finish steps' and acceptance checks' results, the diff, screenshots of the pages it changed and your own proof command's output.",
          )}
        </p>
        {!view && !error && <p className="text-[var(--text-muted)]">…</p>}
        {!view && error && (
          <button type="button" onClick={() => void load()} data-testid="coding-project-proof-pack-retry" className={BTN_SECONDARY}>
            <span className="material-symbols-rounded" style={{ fontSize: 14 }} aria-hidden="true">refresh</span>
            {tr("retry", "Retry")}
          </button>
        )}
        {view && (
          <>
            <div className="space-y-1">
              <p className="text-[var(--text-secondary)]">{tr("codingAgent.projectProof.publishLabel", "On pull requests")}</p>
              <div className={SEGMENTED_TRACK} role="group" aria-label={tr("codingAgent.projectProof.publishLabel", "On pull requests")}>
                {PROOF_PUBLISH_MODES.map((mode) => (
                  <button
                    key={mode}
                    type="button"
                    disabled={busy}
                    aria-pressed={view.publish === mode}
                    onClick={() => { if (view.publish !== mode) void save({ publish: mode }); }}
                    data-testid={`coding-project-proof-publish-${mode}`}
                    className={view.publish === mode ? SEGMENT_ON : SEGMENT_OFF}
                  >
                    {publishWord(mode)}
                  </button>
                ))}
              </div>
              <p className="text-[var(--text-muted)] leading-relaxed">
                {tr(
                  "codingAgent.projectProof.publishHint",
                  "Only the public-safe part is ever published: no local paths, host names, tokens or raw logs. The default is the safe summary.",
                )}
              </p>
            </div>
            <div className="space-y-1">
              <p className="text-[var(--text-secondary)]">{tr("codingAgent.projectProof.screensLabel", "Screenshots")}</p>
              <div className={SEGMENTED_TRACK} role="group" aria-label={tr("codingAgent.projectProof.screensLabel", "Screenshots")}>
                {[true, false].map((on) => (
                  <button
                    key={String(on)}
                    type="button"
                    disabled={busy}
                    aria-pressed={view.screens === on}
                    onClick={() => { if (view.screens !== on) void save({ screens: on }); }}
                    data-testid={`coding-project-proof-screens-${on ? "on" : "off"}`}
                    className={view.screens === on ? SEGMENT_ON : SEGMENT_OFF}
                  >
                    {on ? tr("codingAgent.projectProof.on", "On") : tr("codingAgent.projectProof.off", "Off")}
                  </button>
                ))}
              </div>
              <p className="text-[var(--text-muted)] leading-relaxed">
                {tr("codingAgent.projectProof.screensHint", "The box serves the project and photographs the pages a run's changes touched, when it can; when it cannot, the pack says why.")}
              </p>
            </div>
            <div className="space-y-1" data-testid="coding-project-proof-command">
              <div className="flex items-center gap-2">
                <p className="text-[var(--text-secondary)]">{tr("codingAgent.projectProof.commandLabel", "Custom proof command")}</p>
                {!editing && (
                  <button
                    type="button"
                    disabled={busy}
                    onClick={() => setEditing({ command: view.command ?? "", timeout: String(view.timeoutSec) })}
                    data-testid="coding-project-proof-command-change"
                    className={`${BTN_QUIET} ml-auto`}
                  >
                    {tr("codingAgent.projectProof.change", "Change")}
                  </button>
                )}
              </div>
              {!editing && (
                <>
                  {view.command
                    ? <code className="block font-mono text-[var(--text-primary)] break-all" data-testid="coding-project-proof-command-text">{view.command}</code>
                    : <p className="text-[var(--text-muted)] italic" data-testid="coding-project-proof-command-none">{tr("codingAgent.projectProof.noCommand", "None")}</p>}
                  <p className="text-[var(--text-muted)]" data-testid="coding-project-proof-timeout">
                    {tr("codingAgent.projectProof.timeLimit", "Time limit: {seconds} s", { seconds: view.timeoutSec })}
                  </p>
                </>
              )}
              {editing && (
                <div className="space-y-1.5">
                  <input
                    value={editing.command}
                    maxLength={view.maxCommandChars}
                    onChange={(e) => setEditing({ ...editing, command: e.target.value })}
                    placeholder={tr("codingAgent.projectProof.commandField", "Command")}
                    aria-label={tr("codingAgent.projectProof.commandField", "Command")}
                    data-testid="coding-project-proof-command-input"
                    className={INPUT}
                  />
                  <label className="block text-[var(--text-muted)]">
                    {tr("codingAgent.projectProof.timeoutField", "Time limit in seconds ({min}–{max})", { min: view.minTimeoutSec, max: view.maxTimeoutSec })}
                    <input
                      type="number"
                      inputMode="numeric"
                      min={view.minTimeoutSec}
                      max={view.maxTimeoutSec}
                      step={1}
                      value={editing.timeout}
                      onChange={(e) => setEditing({ ...editing, timeout: e.target.value })}
                      data-testid="coding-project-proof-timeout-input"
                      className={`${INPUT} mt-0.5 max-w-[8rem]`}
                    />
                  </label>
                  <div className="flex flex-wrap gap-1.5">
                    <button type="button" disabled={busy} onClick={() => void saveEdit()} data-testid="coding-project-proof-command-save" className={BTN_SECONDARY}>
                      {tr("codingAgent.projectProof.save", "Save")}
                    </button>
                    <button type="button" onClick={() => setEditing(null)} data-testid="coding-project-proof-command-cancel" className={BTN_QUIET}>
                      {tr("codingAgent.projectProof.cancel", "Cancel")}
                    </button>
                    {view.command && (
                      <button
                        type="button"
                        disabled={busy}
                        onClick={() => void save({ command: null }).then((ok) => { if (ok) setEditing(null); })}
                        data-testid="coding-project-proof-command-remove"
                        className="text-red-300 hover:underline disabled:opacity-50"
                      >
                        {tr("codingAgent.projectProof.remove", "Remove command")}
                      </button>
                    )}
                  </div>
                </div>
              )}
              <p className="text-[var(--text-muted)] leading-relaxed">
                {tr(
                  "codingAgent.projectProof.commandHint",
                  "Runs once in the run's folder after the run is over, in the finish steps' sandbox, within its time limit. Files it writes to $CLAWBOX_PROOF_DIR are attached to the pack. It never fails the run.",
                )}
              </p>
            </div>
          </>
        )}
        {error && view && <p className="text-red-300" role="alert" data-testid="coding-project-proof-pack-error">{error}</p>}
      </div>
    </details>
  );
}
