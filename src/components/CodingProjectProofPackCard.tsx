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
import { Button, Buttons, Field, Fold, Note, Segments, Status } from "./kit";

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

function num(value: unknown, fallback: number): number {
  return typeof value === "number" && Number.isFinite(value) ? value : fallback;
}

export default function CodingProjectProofPackCard({ project, kind }: { project: string; kind: "codeProject" | "folder" }) {
  const tr = useTr();
  const [view, setView] = useState<View | null>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [hidden, setHidden] = useState(false);
  const [open, setOpen] = useState(false);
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

  const screensWord = (on: boolean) => on ? tr("codingAgent.projectProof.on", "On") : tr("codingAgent.projectProof.off", "Off");
  return (
    <Fold
      icon="verified" title={tr("codingAgent.projectProof.title", "Proof pack")} testId="coding-project-proof-pack" buttonTestId="coding-project-proof-pack-open"
      about={view ? <span data-testid="coding-project-proof-pack-state">{publishWord(view.publish)}{" · "}{view.screens ? tr("codingAgent.projectProof.screensOn", "screenshots on") : tr("codingAgent.projectProof.screensOff", "screenshots off")}</span> : undefined}
      open={open} onToggle={(next) => { setOpen(next); if (next && !view) void load(); }}
    >
      <div className="co-fold">
        <p className="k-small">
          {tr(
            "codingAgent.projectProof.hint",
            "What the box keeps of every finished run here, on the run's page: the finish steps' and acceptance checks' results, the diff, screenshots of the pages it changed and your own proof command's output.",
          )}
        </p>
        {!view && !error && <Status tone="busy">{tr("codingAgent.app.reading", "Reading…")}</Status>}
        {!view && error && <Note tone="bad" testId="coding-project-proof-pack-error" action={<Button small icon="refresh" onClick={() => void load()} testId="coding-project-proof-pack-retry">{tr("retry", "Retry")}</Button>}>{error}</Note>}
        {view && (
          <>
            <div className="co-answer">
              <strong>{tr("codingAgent.projectProof.publishLabel", "On pull requests")}</strong>
              <Segments label={tr("codingAgent.projectProof.publishLabel", "On pull requests")} value={view.publish} disabled={busy} onPick={(mode) => { if (view.publish !== mode) void save({ publish: mode }); }}
                options={PROOF_PUBLISH_MODES.map((mode) => ({ id: mode, label: publishWord(mode), testId: `coding-project-proof-publish-${mode}` }))} />
              <p className="k-small">
                {tr(
                  "codingAgent.projectProof.publishHint",
                  "Only the public-safe part is ever published: no local paths, host names, tokens or raw logs. The default is the safe summary.",
                )}
              </p>
            </div>
            <div className="co-answer">
              <strong>{tr("codingAgent.projectProof.screensLabel", "Screenshots")}</strong>
              <Segments label={tr("codingAgent.projectProof.screensLabel", "Screenshots")} value={view.screens ? "on" : "off"} disabled={busy} onPick={(id) => { if (view.screens !== (id === "on")) void save({ screens: id === "on" }); }}
                options={(["on", "off"] as const).map((id) => ({ id, label: screensWord(id === "on"), testId: `coding-project-proof-screens-${id}` }))} />
              <p className="k-small">{tr("codingAgent.projectProof.screensHint", "The box serves the project and photographs the pages a run's changes touched, when it can; when it cannot, the pack says why.")}</p>
            </div>
            <div className="co-answer" data-testid="coding-project-proof-command">
              <strong>{tr("codingAgent.projectProof.commandLabel", "Custom proof command")}</strong>
              {!editing && (
                <>
                  {view.command
                    ? <code className="k-mono" data-testid="coding-project-proof-command-text">{view.command}</code>
                    : <p className="k-small" data-testid="coding-project-proof-command-none">{tr("codingAgent.projectProof.noCommand", "None")}</p>}
                  <p className="k-small" data-testid="coding-project-proof-timeout">{tr("codingAgent.projectProof.timeLimit", "Time limit: {seconds} s", { seconds: view.timeoutSec })}</p>
                  <Button small icon="edit" disabled={busy} onClick={() => setEditing({ command: view.command ?? "", timeout: String(view.timeoutSec) })} testId="coding-project-proof-command-change">{tr("codingAgent.projectProof.change", "Change")}</Button>
                </>
              )}
              {editing && (
                <>
                  <Field label={tr("codingAgent.projectProof.commandField", "Command")} value={editing.command} maxLength={view.maxCommandChars} onChange={(e) => setEditing({ ...editing, command: e.target.value })} testId="coding-project-proof-command-input" />
                  <Field
                    label={tr("codingAgent.projectProof.timeoutField", "Time limit in seconds ({min}–{max})", { min: view.minTimeoutSec, max: view.maxTimeoutSec })}
                    type="number" inputMode="numeric" min={view.minTimeoutSec} max={view.maxTimeoutSec} step={1} value={editing.timeout} onChange={(e) => setEditing({ ...editing, timeout: e.target.value })} testId="coding-project-proof-timeout-input"
                  />
                  <Buttons>
                    <Button small busy={busy} onClick={() => void saveEdit()} testId="coding-project-proof-command-save">{tr("codingAgent.projectProof.save", "Save")}</Button>
                    <Button small kind="quiet" onClick={() => setEditing(null)} testId="coding-project-proof-command-cancel">{tr("codingAgent.projectProof.cancel", "Cancel")}</Button>
                    {view.command && <Button small kind="quiet" tone="bad" disabled={busy} onClick={() => void save({ command: null }).then((ok) => { if (ok) setEditing(null); })} testId="coding-project-proof-command-remove">{tr("codingAgent.projectProof.remove", "Remove command")}</Button>}
                  </Buttons>
                </>
              )}
              <p className="k-small">
                {tr(
                  "codingAgent.projectProof.commandHint",
                  "Runs once in the run's folder after the run is over, in the finish steps' sandbox, within its time limit. Files it writes to $CLAWBOX_PROOF_DIR are attached to the pack. It never fails the run.",
                )}
              </p>
            </div>
          </>
        )}
        {error && view && <Note tone="bad" testId="coding-project-proof-pack-error">{error}</Note>}
      </div>
    </Fold>
  );
}
