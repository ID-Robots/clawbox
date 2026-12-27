"use client";

import { useEffect, useState } from "react";

import { useT } from "@/lib/i18n";
import { Note, Pad, Row, Section, Switch } from "./kit";

// The route's shape, declared here rather than imported, like PathGuardPanel:
// a client component stays a fetch away from the server graph behind it.
interface SharingStatus {
  shared: boolean;
  canChange: boolean;
  available: boolean;
}

// The owner's "Share OpenClaw with all users" switch (Settings → System → Users). Off
// unless the owner turns it on; src/lib/non-owner-scope.ts is what it opens.
//
// SHAPE-CHECKED, not cast: a body without the fields hides the card.
function isStatus(body: unknown): body is SharingStatus {
  if (!body || typeof body !== "object") return false;
  const b = body as Partial<Record<keyof SharingStatus, unknown>>;
  return typeof b.shared === "boolean" && typeof b.canChange === "boolean" && typeof b.available === "boolean";
}

export default function OpenClawSharingCard() {
  const { t } = useT();
  const [status, setStatus] = useState<SharingStatus | null>(null);
  const [busy, setBusy] = useState(false);
  // The route's own sentence for a refusal; "" for a failure that had none.
  const [failed, setFailed] = useState<string | null>(null);

  useEffect(() => {
    let alive = true;
    (async () => {
      try {
        const r = await fetch("/setup-api/settings/openclaw-sharing", { cache: "no-store" });
        if (!r.ok || !alive) return;
        const body: unknown = await r.json();
        if (alive && isStatus(body)) setStatus(body);
      } catch {
        // Nothing to draw: the card stays hidden.
      }
    })();
    return () => { alive = false; };
  }, []);

  async function toggle(shared: boolean) {
    setBusy(true);
    setFailed(null);
    try {
      const r = await fetch("/setup-api/settings/openclaw-sharing", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ shared }),
      });
      const body: unknown = await r.json().catch(() => null);
      if (r.ok && isStatus(body)) {
        setStatus(body);
      } else {
        const error = (body as { error?: unknown } | null)?.error;
        setFailed(typeof error === "string" ? error : "");
      }
    } catch {
      setFailed("");
    } finally {
      setBusy(false);
    }
  }

  // The owner's decision alone, and only where there is an OpenClaw to share.
  if (!status || !status.canChange || !status.available) return null;

  return (
    <Section testId="openclaw-sharing">
      <Row label={t("users.shareOpenclaw.title")} help={t("users.shareOpenclaw.hint")}>
        <Switch on={status.shared} label={t("users.shareOpenclaw.title")} busy={busy} testId="openclaw-sharing-switch" onChange={(shared) => void toggle(shared)} />
      </Row>
      <Pad>
        <p className="k-small" data-testid="openclaw-sharing-state">{t(status.shared ? "users.shareOpenclaw.on" : "users.shareOpenclaw.off")}</p>
        <p className="k-small">{t("users.shareOpenclaw.applies")}</p>
        {failed !== null && <Note tone="bad" testId="openclaw-sharing-failed">{t("users.shareOpenclaw.failed")}{failed ? ` ${failed}` : ""}</Note>}
      </Pad>
    </Section>
  );
}
