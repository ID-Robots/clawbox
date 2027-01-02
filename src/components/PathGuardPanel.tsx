"use client";

import { useEffect, useId, useState } from "react";

import { useT } from "@/lib/i18n";
import { Icon, Note, Row, Switch } from "./kit";

// The route's shape, declared here rather than imported: the server module
// behind it reads config files and spawns processes, and a client component
// must not stand one import away from that graph (the BackgroundJobsPanel
// precedent). What crosses this boundary is JSON over a fetch.
interface PathGuardStatus {
  enabled: boolean;
  loaded: boolean | null;
}

// The owner's switch for the protected-path guard (TASK-1661): on by default,
// it stops the agent from deleting, moving, overwriting or truncating the
// ClawBox tree and the local models (TASK-605). The route is owner-only and
// same-origin, because the guard protects the box FROM the agent.
//
// SHAPE-CHECKED, not cast: a body without the fields hides the card.
function isStatus(body: unknown): body is PathGuardStatus {
  if (!body || typeof body !== "object") return false;
  const b = body as { enabled?: unknown };
  return typeof b.enabled === "boolean";
}

/** Somebody other than the owner reads this and cannot press it: the route refuses them. */
export default function PathGuardPanel({ locked = false }: { locked?: boolean }) {
  const { t } = useT();
  const lockedId = useId();
  const [status, setStatus] = useState<PathGuardStatus | null>(null);
  const [busy, setBusy] = useState(false);
  // The route's own sentence for a refusal, in its own words; "" for a failure
  // that had none (a network error), which draws the catalogue line alone.
  const [failed, setFailed] = useState<string | null>(null);

  // Read once, on mount. `alive` because the answer comes back after an await
  // and a Settings tab is closed by clicking another one.
  useEffect(() => {
    let alive = true;
    (async () => {
      try {
        const r = await fetch("/setup-api/settings/path-guard", { cache: "no-store" });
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
      const r = await fetch("/setup-api/settings/path-guard", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ enabled }),
      });
      const body: unknown = await r.json().catch(() => null);
      // A 502 carries the re-read state beside its error: the switch IS
      // saved, and the card draws that rather than the state it started from.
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

  return (
    <div data-testid="path-guard-panel">
      <Row label={t("settings.pathGuard.title")} help={t("settings.pathGuard.hint")}>
        {busy && <Icon name="" spin />}
        <Switch on={status.enabled} label={t("settings.pathGuard.title")} busy={busy} disabled={locked} describedBy={locked ? lockedId : undefined} testId="path-guard-switch" onChange={(on) => void toggle(on)} />
      </Row>
      {locked && <p id={lockedId} className="k-small" style={{ padding: "0 18px 12px" }}>{t("set.harness.ownerOnly")}</p>}
      {/* Read out as it changes; the switch says on or off to everybody else. */}
      <span className="k-sr" data-testid="path-guard-state">{t(status.enabled ? "settings.pathGuard.on" : "settings.pathGuard.off")}</span>
      {busy && <p className="k-small" role="status" style={{ padding: "0 18px 12px" }} data-testid="path-guard-restarting">{t("settings.pathGuard.applying")}</p>}
      {failed !== null && <div className="k-pad" style={{ paddingTop: 0 }}><Note tone="bad" testId="path-guard-failed">{t("settings.pathGuard.failed")}{failed ? ` ${failed}` : ""}</Note></div>}
    </div>
  );
}
