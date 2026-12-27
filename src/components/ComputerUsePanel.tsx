"use client";

import { useEffect, useState } from "react";

import { useT } from "@/lib/i18n";
import { Icon, Note, Row, Switch } from "./kit";

// The route's shape, declared here rather than imported: the server module
// behind it reads config files and spawns processes, and a client component
// must not stand one import away from that graph (the PathGuardPanel
// precedent). What crosses this boundary is JSON over a fetch.
interface ComputerUseStatus {
  supported: boolean;
  /** The stored decision; null = unreadable (or no leg on this edition). */
  state: "on" | "off" | "unmanaged" | null;
  /** What the decision means for the agent; null = unknown. */
  enabled: boolean | null;
}

// The owner's switch for Hermes' built-in computer_use toolset (desktop
// control), src/lib/computer-use-switch.ts. DORMANT: the route answers 404
// unless CLAWBOX_COMPUTER_USE_SETTING=1, and a 404 draws nothing. On the
// OpenClaw edition there is no leg, so the card says so instead of offering a
// switch that would do nothing.
//
// SHAPE-CHECKED, not cast: a body without the fields hides the card.
function isStatus(body: unknown): body is ComputerUseStatus {
  if (!body || typeof body !== "object") return false;
  const b = body as { supported?: unknown; state?: unknown; enabled?: unknown };
  return typeof b.supported === "boolean"
    && (b.state === null || b.state === "on" || b.state === "off" || b.state === "unmanaged")
    && (b.enabled === null || typeof b.enabled === "boolean");
}

const STATE_KEY = {
  on: "settings.computerUse.on",
  off: "settings.computerUse.off",
  unmanaged: "settings.computerUse.default",
} as const;

export default function ComputerUsePanel() {
  const { t } = useT();
  const [status, setStatus] = useState<ComputerUseStatus | null>(null);
  const [busy, setBusy] = useState(false);
  // The route's own sentence for a refusal; "" for a failure that had none.
  const [failed, setFailed] = useState<string | null>(null);

  useEffect(() => {
    let alive = true;
    (async () => {
      try {
        const r = await fetch("/setup-api/settings/computer-use", { cache: "no-store" });
        if (!r.ok || !alive) return;
        const body: unknown = await r.json();
        if (alive && isStatus(body)) setStatus(body);
      } catch {
        // Nothing to say and nothing to draw: the panel stays hidden.
      }
    })();
    return () => { alive = false; };
  }, []);

  async function toggle(enabled: boolean) {
    setBusy(true);
    setFailed(null);
    try {
      const r = await fetch("/setup-api/settings/computer-use", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ enabled }),
      });
      const body: unknown = await r.json().catch(() => null);
      // A 502 carries the re-read state beside its error: the switch IS saved.
      if (isStatus(body)) setStatus(body);
      if (!r.ok) {
        const error = (body as { error?: unknown } | null)?.error;
        setFailed(typeof error === "string" ? error : "");
      }
    } catch {
      setFailed("");
    } finally {
      setBusy(false);
    }
  }

  if (!status) return null;
  const on = status.enabled === true;

  return (
    <div data-testid="computer-use-panel">
      <Row label={t("settings.computerUse.title")} help={t("settings.computerUse.hint")}>
        {status.supported ? (
          <>
            {busy && <Icon name="" spin />}
            <Switch on={on} label={t("settings.computerUse.title")} busy={busy} testId="computer-use-switch" onChange={(next) => void toggle(next)} />
          </>
        ) : <span className="k-small" data-testid="computer-use-unsupported">{t("settings.computerUse.unsupported")}</span>}
      </Row>
      {status.supported && <p className="k-small" style={{ padding: "0 18px 12px" }} data-testid="computer-use-state">{t(status.state ? STATE_KEY[status.state] : "settings.computerUse.unknown")}</p>}
      {busy && <p className="k-small" role="status" style={{ padding: "0 18px 12px" }} data-testid="computer-use-applying">{t("settings.computerUse.applying")}</p>}
      {failed !== null && <div className="k-pad" style={{ paddingTop: 0 }}><Note tone="bad" testId="computer-use-failed">{t("settings.computerUse.failed")}{failed ? ` ${failed}` : ""}</Note></div>}
    </div>
  );
}
