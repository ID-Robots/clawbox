"use client";

import { useEffect, useState } from "react";
import { onProvidersChanged } from "@/lib/ui-events";
import type { SettingsContext } from "./context";

/** Which AI answers the chat, and what the box runs itself. Moved as it was from SettingsApp (TASK-3907). */
export function useAiStatus({ reads, page }: SettingsContext) {
  /* ── AI Provider ── */
  const [aiProvider, setAiProvider] = useState<{ connected: boolean; provider: string | null; providerLabel: string | null; mode: string | null; model: string | null; clawaiTier: "flash" | "pro" | null; clawaiTokenRejected?: boolean; clawaiConfigured?: boolean } | null>(null);
  useEffect(() => {
    if (!reads || (page !== "ai" && page !== "home")) return;
    const load = () => {
      fetch("/setup-api/ai-models/status", { cache: "no-store" }).then((r) => (r.ok ? r.json() : null)).then((d) => { if (typeof d?.connected === "boolean") setAiProvider(d); }).catch(() => {});
    };
    load();
    // And again whenever the providers change. This card names the ACTIVE
    // provider and its model, so a default chosen from the strip directly above
    // it made the two disagree on screen — the strip showing the new default
    // while the card underneath still named the old one — until the section was
    // left and re-entered. Seen on a live box, in the same window.
    return onProvidersChanged(load);
  }, [reads, page]);

  // Only the sidebar subtitle reads this; the pane itself (LocalAiPanel) polls
  // its own inventory. Read once when the section opens and again when the
  // providers change — the subtitle names the configured model, which changes
  // through actions, not on its own.
  const [localAiStatus, setLocalAiStatus] = useState<{ configured: boolean; provider: string | null; model: string | null; externalName?: string | null } | null>(null);
  useEffect(() => {
    if (page !== "localAi") return;
    const load = () => {
      fetch("/setup-api/setup/status", { cache: "no-store" })
        .then(r => r.json())
        .then(data => setLocalAiStatus({
          configured: !!data.local_ai_configured,
          provider: typeof data.local_ai_provider === "string" ? data.local_ai_provider : null,
          model: typeof data.local_ai_model === "string" ? data.local_ai_model : null,
          // An external engine in the slot (TASK-2376) is named for its model,
          // the way the chat header names it.
          externalName: typeof data.external_engine?.displayName === "string" ? data.external_engine.displayName : null,
        }))
        .catch(() => setLocalAiStatus({ configured: false, provider: null, model: null }));
    };
    load();
    return onProvidersChanged(load);
  }, [page]);

  return {
    aiProvider,
    setAiProvider,
    localAiStatus,
    setLocalAiStatus,
  };
}
