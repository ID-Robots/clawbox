"use client";

import { useEffect, useState } from "react";

import { useT } from "@/lib/i18n";
import { Note, Pad, Row, Section, Status, Switch } from "./kit";

// The route's shape, declared here rather than imported, like OpenClawSharingCard:
// a client component stays a fetch away from the server graph behind it.
interface OrgModeStatus {
  orgMode: boolean;
  canChange: boolean;
}

// The owner's "Organisation mode" switch (Settings → System → Users). Off
// unless the owner turns it on; src/lib/org-mode.ts is what it narrows.
//
// SHAPE-CHECKED, not cast: a body without the fields hides the card.
function isStatus(body: unknown): body is OrgModeStatus {
  if (!body || typeof body !== "object") return false;
  const b = body as Partial<Record<keyof OrgModeStatus, unknown>>;
  return typeof b.orgMode === "boolean" && typeof b.canChange === "boolean";
}

const URL_ = "/setup-api/settings/org-mode";

export default function OrgModeCard({ onChange }: { onChange?: (orgMode: boolean) => void } = {}) {
  const { t } = useT();
  const [status, setStatus] = useState<OrgModeStatus | null>(null);
  // The panel around the card says what other users get, which this decides.
  useEffect(() => {
    if (status) onChange?.(status.orgMode);
  }, [status, onChange]);
  const [busy, setBusy] = useState(false);
  // The route's own sentence for a refusal; "" for a failure that had none.
  const [failed, setFailed] = useState<string | null>(null);

  useEffect(() => {
    let alive = true;
    (async () => {
      try {
        const r = await fetch(URL_, { cache: "no-store" });
        if (!r.ok || !alive) return;
        const body: unknown = await r.json();
        if (alive && isStatus(body)) setStatus(body);
      } catch {
        // Nothing to draw: the card stays hidden.
      }
    })();
    return () => { alive = false; };
  }, []);

  async function toggle(orgMode: boolean) {
    setBusy(true);
    setFailed(null);
    try {
      const r = await fetch(URL_, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ orgMode }),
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

  // The owner's decision alone.
  if (!status || !status.canChange) return null;

  return (
    <Section testId="org-mode">
      <Row label={t("users.orgMode.title")} help={<>{t("users.orgMode.hint")} {t("users.orgMode.applies")}</>}>
        <Switch on={status.orgMode} label={t("users.orgMode.title")} busy={busy} testId="org-mode-switch" onChange={(on) => void toggle(on)} />
      </Row>
      <Pad>
        <Status tone={status.orgMode ? "good" : undefined} testId="org-mode-state">{t(status.orgMode ? "users.orgMode.on" : "users.orgMode.off")}</Status>
        {failed !== null && <Note tone="bad" testId="org-mode-failed">{t("users.orgMode.failed")}{failed ? ` ${failed}` : ""}</Note>}
      </Pad>
    </Section>
  );
}
