"use client";

import { useCallback, useEffect, useRef, useState } from "react";
import { useReconnect } from "@/hooks/useReconnect";

/** stopping, off: on the way down for good. waiting, reconnecting, back: a restart, there and back. */
export type PowerPhase = "stopping" | "off" | "waiting" | "reconnecting" | "back";

const GONE_MS = 4_000;
const GIVE_UP_MS = 5 * 60_000;

/** Restart or switch off, by the same route the power menu in the desktop's tray uses. */
export function usePower(t: (key: string) => string) {
  const [phase, setPhase] = useState<PowerPhase | null>(null);
  const [error, setError] = useState<string | null>(null);
  const timer = useRef<ReturnType<typeof setTimeout> | null>(null);
  useEffect(() => () => { if (timer.current) clearTimeout(timer.current); }, []);

  const start = useCallback(async (action: "restart" | "shutdown") => {
    setError(null);
    setPhase(action === "restart" ? "waiting" : "stopping");
    try {
      const res = await fetch("/setup-api/system/power", { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ action }) });
      if (!res.ok) {
        const data = await res.json().catch(() => ({})) as { error?: unknown };
        throw new Error(typeof data.error === "string" ? data.error : t("tray.powerFailed"));
      }
    } catch (err) {
      setPhase(null);
      setError(err instanceof Error && err.message ? err.message : t("tray.powerFailed"));
      return;
    }
    // Until it has really gone down, its answers are the old ones.
    timer.current = setTimeout(() => setPhase(action === "restart" ? "reconnecting" : "off"), GONE_MS);
  }, [t]);

  useEffect(() => {
    if (phase !== "reconnecting") return;
    const giveUp = setTimeout(() => { setPhase(null); setError(t("tray.powerFailed")); }, GIVE_UP_MS);
    return () => clearTimeout(giveUp);
  }, [phase, t]);
  useReconnect({
    enabled: phase === "reconnecting",
    graceMs: 1_000,
    intervalMs: 3_000,
    probe: async () => {
      try { return (await fetch("/setup-api/setup/status", { cache: "no-store", signal: AbortSignal.timeout(3_000) })).ok; } catch { return false; }
    },
    onReady: () => { setPhase("back"); timer.current = setTimeout(() => window.location.reload(), 1_500); },
  });
  return { phase, error, start };
}
