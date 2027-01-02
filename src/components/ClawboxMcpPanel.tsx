"use client";

import { useEffect, useId, useState } from "react";

import { useT } from "@/lib/i18n";
import { Icon, Note, Row, Switch } from "./kit";

// The route's shape, declared here rather than imported: the server module
// behind it reads config files and spawns processes, and a client component
// must not stand one import away from that graph (the BackgroundJobsPanel
// precedent). What crosses this boundary is JSON over a fetch.
interface McpStatus {
  enabled: boolean;
  registered: { openclaw: boolean | null; hermes: boolean | null };
}

// The owner's on/off switch for the ClawBox MCP server — the assistant's
// device tools (owner's request 2026-09-15). The MCP server is what lets the
// assistant operate the box at all: system, files, apps, the browser, the
// coding agent. With it off the assistant can still chat and cannot touch the
// box. The route this writes is owner-only AND same-origin, because a tool
// that could switch itself back on would make the owner's "off" temporary.
//
// SHAPE-CHECKED, not cast: this is mounted inside Settings, so a body without
// the fields — an older server, the e2e mock's `{}` — must hide the card
// rather than throw and take the whole window down.
function isStatus(body: unknown): body is McpStatus {
  if (!body || typeof body !== "object") return false;
  const b = body as { enabled?: unknown; registered?: unknown };
  return typeof b.enabled === "boolean" && !!b.registered && typeof b.registered === "object";
}

/** Somebody other than the owner reads this and cannot press it: the route refuses them. */
export default function ClawboxMcpPanel({ locked = false }: { locked?: boolean }) {
  const { t } = useT();
  const lockedId = useId();
  const [status, setStatus] = useState<McpStatus | null>(null);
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
        const r = await fetch("/setup-api/harness/mcp", { cache: "no-store" });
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
      const r = await fetch("/setup-api/harness/mcp", {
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
    <div data-testid="clawbox-mcp-panel">
      <Row label={t("settings.mcp.title")} help={t("settings.mcp.hint")}>
        {busy && <Icon name="" spin />}
        <Switch on={status.enabled} label={t("settings.mcp.title")} busy={busy} disabled={locked} describedBy={locked ? lockedId : undefined} testId="clawbox-mcp-switch" onChange={(on) => void toggle(on)} />
      </Row>
      {locked && <p id={lockedId} className="k-small" style={{ padding: "0 18px 12px" }}>{t("set.harness.ownerOnly")}</p>}
      {/* Read out as it changes; the switch says on or off to everybody else. */}
      <span className="k-sr" data-testid="clawbox-mcp-state">{t(status.enabled ? "settings.mcp.on" : "settings.mcp.off")}</span>
      {busy && <p className="k-small" role="status" style={{ padding: "0 18px 12px" }} data-testid="clawbox-mcp-restarting">{t("settings.mcp.restarting")}</p>}
      {failed !== null && <div className="k-pad" style={{ paddingTop: 0 }}><Note tone="bad" testId="clawbox-mcp-failed">{t("settings.mcp.failed")}{failed ? ` ${failed}` : ""}</Note></div>}
    </div>
  );
}
