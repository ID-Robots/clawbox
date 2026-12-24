"use client";

import { useCallback, useState } from "react";
import { useT } from "@/lib/i18n";
import { apiError, type ScreenLink } from "./use-screen";

/**
 * Install or repair, for a box whose screen service is unreachable or missing:
 * `install.sh --step vnc_install` through /setup-api/install/run-step (there is
 * no dedicated /setup-api/vnc/repair route). On success the box restarts, so
 * the freshly installed clawbox-vnc / websockify services come up cleanly.
 */
export function useRepair({ setupFetch, found }: Pick<ScreenLink, "setupFetch" | "found">) {
  const { t } = useT();
  const [repairState, setRepairState] = useState<"idle" | "repairing" | "rebooting" | "failed">("idle");
  const [repairError, setRepairError] = useState<string | null>(null);

  const repair = useCallback(async () => {
    setRepairError(null);
    setRepairState("repairing");
    try {
      const result = await setupFetch<{ ok?: boolean; error?: string }>("/setup-api/install/run-step", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ step: "vnc_install" }),
      });
      // Signed out meanwhile: the page asks for that instead.
      if (!result) { setRepairState("idle"); return; }
      if (result.kind === "error" || !result.data.ok) {
        setRepairError(
          apiError(result.data) || `vnc_install failed (HTTP ${result.response.status})`,
        );
        setRepairState("failed");
        return;
      }
      // Repair succeeded — reboot so the freshly-installed services start
      // cleanly. /setup-api/system/power triggers `systemctl reboot` after
      // a 1.5s delay so the response reaches us first. Only flip into the
      // "rebooting" state once the request is accepted; a 4xx/5xx here
      // would otherwise leave the UI stuck on the rebooting spinner.
      try {
        const rebootResult = await setupFetch<{ error?: string }>("/setup-api/system/power", {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ action: "restart" }),
        });
        if (!rebootResult) { setRepairState("idle"); return; }
        if (rebootResult.kind === "error") {
          setRepairError(
            apiError(rebootResult.data)
              || `Reboot request failed (HTTP ${rebootResult.response.status})`,
          );
          setRepairState("failed");
          return;
        }
        setRepairState("rebooting");
      } catch {
        // The reboot itself severs the connection — treat transport errors
        // as a successful reboot trigger and let the user wait it out.
        setRepairState("rebooting");
      }
      // Once we're in the rebooting state, start polling /setup-api/vnc so
      // the panel auto-recovers when the device comes back. Without this
      // the UI would sit on the "Rebooting…" spinner indefinitely; the
      // user would have to reload the whole page to dismiss it.
      const start = Date.now();
      const TIMEOUT_MS = 5 * 60 * 1000;
      const POLL_INTERVAL_MS = 4_000;
      while (Date.now() - start < TIMEOUT_MS) {
        await new Promise((r) => setTimeout(r, POLL_INTERVAL_MS));
        try {
          const probe = await setupFetch<{ available?: boolean; wsPort?: number }>(
            "/setup-api/vnc",
            { cache: "no-store" },
          );
          if (!probe) { setRepairState("idle"); return; }
          if (probe.kind === "error") continue;
          const data = probe.data;
          if (data?.available) {
            setRepairState("idle");
            setRepairError(null);
            found(data.wsPort);
            return;
          }
        } catch { /* device still rebooting, keep waiting */ }
      }
      setRepairError(t("vnc.rebootTimeout"));
      setRepairState("failed");
    } catch (err) {
      setRepairError(err instanceof Error ? err.message : "Repair request failed");
      setRepairState("failed");
    }
  }, [found, setupFetch, t]);

  return { repairState, repairError, repair };
}
