"use client";

import { useState } from "react";
import { useT } from "@/lib/i18n";
import { isPlanGate } from "@/lib/paid-plan-gate";
import { notifyMemoryShardChanged } from "@/lib/ui-events";
import type { MemoryShardSettingsState } from "./model";

/** The owner's consent to have their documents read, on and off; and starting over. Never shown before the box has said yes. */
export function useSwitch(state: MemoryShardSettingsState, onChanged: (next: MemoryShardSettingsState) => void, onReset?: () => void) {
  const { t } = useT();
  const [busy, setBusy] = useState<"switch" | "reset" | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [resetError, setResetError] = useState<string | null>(null);

  const save = async (next: boolean) => {
    setBusy("switch");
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
      setBusy(null);
    }
  };

  /** True once the box has forgotten its setup. */
  const reset = async (): Promise<boolean> => {
    setBusy("reset");
    setResetError(null);
    try {
      const res = await fetch("/setup-api/clawkeep/memory/reset", { method: "POST" });
      if (!res.ok) throw new Error("reset");
      notifyMemoryShardChanged();
      onReset?.();
      return true;
    } catch {
      setResetError(t("clawkeep.memory.reset.failed"));
      return false;
    } finally {
      setBusy(null);
    }
  };

  return { busy, error, resetError, save, reset, clearReset: () => setResetError(null) };
}
