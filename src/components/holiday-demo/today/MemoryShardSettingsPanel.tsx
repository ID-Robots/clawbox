"use client";

import { useEffect, useRef, useState } from "react";
import { useT } from "./words";
import { notifyMemoryShardChanged } from "@/lib/ui-events";
import HelpTip from "@/components/HelpTip";
import MemoryShardEmbedderCard from "./MemoryShardEmbedderCard";
import MemoryShardFolders from "./MemoryShardFolders";
import StatusMessage from "@/components/StatusMessage";
import { PaidPlanNotice } from "./PaidFeatureGate";
import { enableBlockedBy, isPlanGate, type PlanGate } from "@/lib/paid-plan-gate";
import { BTN_DANGER, BTN_SECONDARY, CARD } from "@/components/coding-agent-ui";

/**
 * Memory Shard's settings page, embedded in its own window.
 *
 * The same page the Coding Agent has, for the same reason: the two switches an
 * owner is asked to think about — "may this box run a shell for the assistant"
 * and "may this box read my documents into an index" — belong beside the thing
 * they govern, not in a Settings window that would then have to explain what
 * they refer to. Everything here is the owner's consent, so every write goes
 * through an owner-only route and none of it is optimistic.
 */

/** What the app knows about the feature, and what a save answers with. */
export interface MemoryShardSettingsState {
  enabled: boolean;
  setupComplete: boolean;
  /** Does this box's ClawBox AI plan cover Memory Shard, and which plan is on
   *  record? Optional: a server that predates the gate answers with none, and
   *  nothing is then drawn rather than a warning being invented. */
  planGate?: PlanGate;
}

/** How long the reset stays armed after the first tap. */
const CONFIRM_MS = 5_000;

/**
 * The desktop's switch. Drawn here rather than imported because the Coding
 * Agent's identical control is private to its own settings file; the two are
 * built from the same tokens, and lifting one into a shared kit is a change
 * that has to own both files.
 */
function Switch({ checked, busy, disabled, label, onChange, testId = "memory-shard-switch" }: {
  checked: boolean;
  busy: boolean;
  /** Held for a reason other than a write in flight — today, the paid plan. */
  disabled: boolean;
  label: string;
  onChange: (next: boolean) => void;
  testId?: string;
}) {
  return (
    <div className="flex items-center gap-2 shrink-0">
      {busy && (
        // motion-safe: a spinner that keeps turning for an owner who asked the
        // OS for reduced motion is the one thing a spinner must not do.
        <span
          className="material-symbols-rounded motion-safe:animate-spin text-[var(--text-muted)]"
          style={{ fontSize: 18 }}
          aria-hidden="true"
          data-testid="memory-shard-switch-busy"
        >
          progress_activity
        </span>
      )}
      <button
        type="button"
        role="switch"
        aria-label={label}
        aria-checked={checked}
        aria-busy={busy}
        disabled={busy || disabled}
        onClick={() => onChange(!checked)}
        data-testid={testId}
        className={`relative inline-flex h-6 w-11 items-center rounded-full transition-colors cursor-pointer disabled:opacity-50 disabled:cursor-not-allowed ${
          checked ? "bg-[var(--coral-bright)]" : "bg-gray-600"
        }`}
      >
        <span className={`inline-block h-4 w-4 rounded-full bg-white transition-transform ${checked ? "translate-x-6" : "translate-x-1"}`} />
      </button>
    </div>
  );
}

export default function MemoryShardSettingsPanel({ state, onChanged, onReset }: {
  state: MemoryShardSettingsState;
  /** The state the route answered with — the host owns it, so the header chip
   *  and this switch cannot disagree about what was saved. */
  onChanged: (next: MemoryShardSettingsState) => void;
  /** Called after a successful reset, so the host can leave this page: the
   *  setup it describes no longer exists and the window's front door is the
   *  wizard again. */
  onReset: () => void;
}) {
  const { t } = useT();
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [confirmReset, setConfirmReset] = useState(false);
  const [resetError, setResetError] = useState<string | null>(null);
  const timer = useRef<ReturnType<typeof setTimeout> | null>(null);

  useEffect(() => () => { if (timer.current) clearTimeout(timer.current); }, []);

  const save = async (next: boolean) => {
    setBusy(true);
    setError(null);
    try {
      const res = await fetch("/setup-api/clawkeep/memory/enable", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ enabled: next }),
      });
      if (!res.ok) throw new Error("enable");
      // What the ROUTE says, never what was clicked: this switch is the
      // owner's consent for the box to read their documents, and a switch that
      // showed On over a write the box refused would be a lie about that.
      const body = await res.json() as { enabled?: unknown; setupComplete?: unknown; planGate?: unknown };
      onChanged({
        enabled: typeof body.enabled === "boolean" ? body.enabled : next,
        setupComplete: typeof body.setupComplete === "boolean" ? body.setupComplete : state.setupComplete,
        // The route re-reads the gate beside the two flags; an older server
        // sends none, and the previous reading is then kept rather than the
        // notice flickering off on every save.
        planGate: isPlanGate(body.planGate) ? body.planGate : state.planGate,
      });
      // Another Memory Shard window — or the same app open at
      // /app/memory-shard on a phone — follows the switch it did not flip.
      notifyMemoryShardChanged();
    } catch {
      setError(t("clawkeep.memory.settings.saveFailed"));
    } finally {
      setBusy(false);
    }
  };

  const armReset = () => {
    if (timer.current) clearTimeout(timer.current);
    timer.current = setTimeout(() => { timer.current = null; setConfirmReset(false); }, CONFIRM_MS);
    setConfirmReset(true);
  };

  // Two taps, like every other step on this box that cannot be undone by
  // pressing it again. Nothing it clears is expensive to re-enter — the
  // folders, the model and the index all stay — but it does take the owner
  // back through onboarding, which is not something a stray tap should do.
  const reset = async () => {
    if (!confirmReset) { armReset(); return; }
    if (timer.current) clearTimeout(timer.current);
    timer.current = null;
    setConfirmReset(false);
    setBusy(true);
    setResetError(null);
    try {
      const res = await fetch("/setup-api/clawkeep/memory/reset", { method: "POST" });
      if (!res.ok) throw new Error("reset");
      notifyMemoryShardChanged();
      onReset();
    } catch {
      setResetError(t("clawkeep.memory.reset.failed"));
    } finally {
      setBusy(false);
    }
  };

  return (
    <div className="w-full space-y-5" data-testid="memory-shard-settings-panel">
      <div className={CARD}>
        {/* One row: what this is, and whether it is on. */}
        <div className="flex items-start justify-between gap-4">
          <div className="min-w-0">
            <div className="flex items-center gap-2">
              <span className="material-symbols-rounded text-[var(--coral-bright)]" style={{ fontSize: 18 }} aria-hidden="true">database</span>
              <label className="text-[10px] font-semibold text-[var(--text-muted)] uppercase tracking-widest">
                {t("clawkeep.memory.settings.switchTitle")}
              </label>
            </div>
            <p className="text-[11px] text-[var(--text-muted)] mt-1 leading-relaxed">
              {t("clawkeep.memory.settings.switchHint")}
            </p>
            {/* The plan does not cover this. Beside the switch, for the reason
                the Coding Agent's identical line is: an already-indexing box
                is never auto-disabled, so this can sit over a switch that is
                on, and that is the state worth naming. */}
            <PaidPlanNotice gate={state.planGate} />
          </div>
          <Switch
            checked={state.enabled}
            busy={busy}
            // A switch that posts a request the box will answer 402 is not a
            // switch, and the generic "could not save" it produced named
            // nothing the owner could act on. Only the OFF-to-ON move is held:
            // a box already indexing when its plan lapsed must still be
            // switchable off.
            disabled={enableBlockedBy(state.planGate, state.enabled)}
            label={t("clawkeep.memory.settings.switchTitle")}
            onChange={(next) => void save(next)}
          />
        </div>

        {/* Said plainly, because the honest promise is narrow: ClawBox stops
            starting passes, and what is already indexed stays searchable. */}
        {!state.enabled && (
          <p className="text-[11px] text-amber-400 mt-3 leading-relaxed" data-testid="memory-shard-off-hint">
            {t("clawkeep.memory.settings.offHint")}
          </p>
        )}

        {error && <StatusMessage type="error" message={error} />}
      </div>

      {/* Where the index is embedded — the ClawBox AI cloud or the model on
          this box — beside the switch that governs whether it is built. */}
      <MemoryShardEmbedderCard />

      {/* Whether the index is kept in the system's memory, beside where it is embedded. */}
      <IndexInRamCard />

      {/* Which of the owner's own documents the box reads is the other half
          of the consent the switch above gives, so it sits beside it — before
          this card the folders lived only in the wizard's first step, and once
          setup was over there was no way to see or change them. The list and
          its picker are the wizard's own component, so the two cannot drift. */}
      <div className={CARD} data-testid="memory-shard-folders-card">
        <div className="flex items-center gap-2">
          <span className="material-symbols-rounded text-[var(--coral-bright)]" style={{ fontSize: 18 }} aria-hidden="true">folder_open</span>
          <span className="text-[10px] font-semibold text-[var(--text-muted)] uppercase tracking-widest">
            {t("clawkeep.memory.folders.title")}
          </span>
        </div>
        <p className="text-[11px] text-[var(--text-muted)] mt-1 leading-relaxed">
          {t("clawkeep.memory.folders.hint")}
        </p>
        <MemoryShardFolders />
      </div>

      {/* The one owner tool this app has, in the row the Coding Agent's three
          sit in, so the two settings pages read as one family. */}
      <div className={`${CARD} grid gap-4 grid-cols-1 @md:grid-cols-2`} data-testid="memory-shard-owner-tools">
        <div className="flex flex-wrap items-center gap-2" data-testid="memory-shard-reset-card">
          {/* The name of the thing, beside its own help mark, the way every
              other row on this page and on the Coding Agent's is built. The
              mark's accessible name is "Start over" — which nothing on screen
              said, because the only visible words were the button's "Reset". */}
          <div className="basis-full flex items-center gap-1.5">
            <span className="text-xs font-medium text-[var(--text-secondary)]">
              {t("clawkeep.memory.reset.title")}
            </span>
            <HelpTip
              text={t("clawkeep.memory.reset.hint")}
              label={t("clawkeep.memory.reset.title")}
              testId="memory-shard-reset-help"
            />
          </div>
          <button
            type="button"
            onClick={() => void reset()}
            disabled={busy}
            data-testid="memory-shard-reset"
            className={`${confirmReset ? BTN_DANGER : BTN_SECONDARY} flex-1`}
          >
            {confirmReset ? t("clawkeep.memory.reset.confirm") : t("clawkeep.memory.reset.button")}
          </button>
          {/* Full-basis so the message lands under the button rather than
              beside it as a third column in this wrapping row. */}
          {resetError && <p className="basis-full mt-2 text-[11px] text-red-400" role="alert">{resetError}</p>}
        </div>
      </div>
    </div>
  );
}

/** What `clawkeep/memory/ram` answers (src/lib/memory-shard-ram.ts). */
interface IndexInRam {
  on: boolean;
  bytes: number;
  availableBytes: number | null;
  stopped: { reason: "too_big" | "memory_unknown"; bytes: number; availableBytes: number | null; at: string } | null;
}

function sizeText(bytes: number | null, locale: string): string {
  const mb = (bytes ?? 0) / 1_048_576;
  const fmt = (n: number) => new Intl.NumberFormat(locale, { maximumFractionDigits: 1 }).format(n);
  return mb >= 1024 ? `${fmt(mb / 1024)} GB` : `${fmt(mb)} MB`;
}

/**
 * "Keep the index in RAM": off by default. On, the box reads the index files
 * through every two minutes at the lowest priority so the system keeps them
 * in memory. What the switch shows is what the route answered, as above.
 * Hidden on a server from before the setting (no route).
 */
function IndexInRamCard() {
  const { t, locale } = useT();
  const [state, setState] = useState<IndexInRam | null>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    let live = true;
    fetch("/setup-api/clawkeep/memory/ram")
      .then((res) => (res.ok ? (res.json() as Promise<IndexInRam>) : null))
      .then((body) => { if (live && body && typeof body.on === "boolean") setState(body); })
      .catch(() => undefined);
    return () => { live = false; };
  }, []);

  if (!state) return null;

  const save = async (on: boolean) => {
    setBusy(true);
    setError(null);
    try {
      const res = await fetch("/setup-api/clawkeep/memory/ram", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ on }),
      });
      const body = await res.json().catch(() => null) as (IndexInRam & { code?: string }) | null;
      if (res.status === 409 && body && typeof body.on === "boolean") {
        setState(body);
        setError(body.code === "too_big"
          ? t("clawkeep.memory.ram.refusedTooBig", { size: sizeText(body.bytes, locale), free: sizeText(body.availableBytes, locale) })
          : t("clawkeep.memory.ram.refusedUnknown"));
        return;
      }
      if (!res.ok || !body || typeof body.on !== "boolean") throw new Error("ram");
      setState(body);
    } catch {
      setError(t("clawkeep.memory.ram.failed"));
    } finally {
      setBusy(false);
    }
  };

  return (
    <div className={CARD} data-testid="memory-shard-ram-card">
      <div className="flex items-start justify-between gap-4">
        <div className="min-w-0">
          <div className="flex items-center gap-2">
            <span className="material-symbols-rounded text-[var(--coral-bright)]" style={{ fontSize: 18 }} aria-hidden="true">memory</span>
            <span className="text-[10px] font-semibold text-[var(--text-muted)] uppercase tracking-widest">
              {t("clawkeep.memory.ram.title")}
            </span>
          </div>
          <p className="text-[11px] text-[var(--text-muted)] mt-1 leading-relaxed">{t("clawkeep.memory.ram.hint")}</p>
        </div>
        <Switch
          checked={state.on}
          busy={busy}
          disabled={false}
          label={t("clawkeep.memory.ram.title")}
          onChange={(next) => void save(next)}
          testId="memory-shard-ram-switch"
        />
      </div>
      {state.on && (
        <p className="text-[11px] text-[var(--text-secondary)] mt-3" data-testid="memory-shard-ram-holds">
          {t("clawkeep.memory.ram.holds", { size: sizeText(state.bytes, locale) })}
        </p>
      )}
      {!state.on && state.stopped && !error && (
        <p className="text-[11px] text-amber-400 mt-3 leading-relaxed" data-testid="memory-shard-ram-stopped">
          {state.stopped.reason === "too_big"
            ? t("clawkeep.memory.ram.stoppedTooBig", { size: sizeText(state.stopped.bytes, locale), free: sizeText(state.stopped.availableBytes, locale) })
            : t("clawkeep.memory.ram.stoppedUnknown")}
        </p>
      )}
      {error && <StatusMessage type="error" message={error} />}
    </div>
  );
}
