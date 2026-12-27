"use client";

import { useCallback, useEffect, useState } from "react";
import { onProvidersChanged } from "@/lib/ui-events";
import type { SettingsContext } from "./context";

/** Which AI answers the chat, and what the box runs itself. Moved as it was from SettingsApp (TASK-3907). */
export function useAiStatus({ reads, page }: SettingsContext) {
  /* ── AI Provider ── */
  const [aiProvider, setAiProvider] = useState<{ connected: boolean; provider: string | null; providerLabel: string | null; mode: string | null; model: string | null; clawaiTier: "flash" | "pro" | null; clawaiTokenRejected?: boolean; clawaiConfigured?: boolean } | null>(null);
  /** The last read brought nothing: said only while there is no earlier answer to show. */
  const [aiFailed, setAiFailed] = useState(false);
  const load = useCallback(() => {
    fetch("/setup-api/ai-models/status", { cache: "no-store" }).then((r) => (r.ok ? r.json() : null)).then((d) => {
      const answered = typeof d?.connected === "boolean";
      if (answered) setAiProvider(d);
      setAiFailed(!answered);
    }).catch(() => setAiFailed(true));
  }, []);
  useEffect(() => {
    if (!reads || (page !== "ai" && page !== "home")) return;
    load();
    // And again whenever the providers change. This card names the ACTIVE
    // provider and its model, so a default chosen from the strip directly above
    // it made the two disagree on screen — the strip showing the new default
    // while the card underneath still named the old one — until the section was
    // left and re-entered. Seen on a live box, in the same window.
    return onProvidersChanged(load);
  }, [reads, page, load]);

  return {
    aiProvider,
    aiSilent: aiFailed && aiProvider === null,
    loadAi: load,
  };
}
