"use client";

import { useCallback, useEffect, useState } from "react";
import { useT } from "@/lib/i18n";
import { Button, Note, Pad, Row, Status } from "@/components/kit";
import { Card } from "@/components/local-ai/ui";

/**
 * Settings → Local AI → App keys (TASK-3509).
 *
 * Every app on the box that has a key to the local AI endpoint
 * (`/setup-api/local-ai/apps/v1`), with what it has used and a Revoke behind a
 * second tap. One route, `/setup-api/local-ai/app-keys`: GET lists (never the
 * key), POST `{ action: "revoke", app }` revokes for good.
 */

interface AppKeyRow {
  app: string;
  name: string;
  createdAt: string;
  revokedAt: string | null;
  usage: { requests: number; promptTokens: number; completionTokens: number; lastUsedAt: string | null };
}

const ROUTE = "/setup-api/local-ai/app-keys";

export default function AppKeysCard() {
  const { t, locale } = useT();
  const [apps, setApps] = useState<AppKeyRow[] | null>(null);
  const [readFailed, setReadFailed] = useState(false);
  const [confirming, setConfirming] = useState<string | null>(null);
  const [revoking, setRevoking] = useState<string | null>(null);
  const [failure, setFailure] = useState<"revokeFailed" | "ownerOnly" | null>(null);

  const load = useCallback(async () => {
    try {
      const res = await fetch(ROUTE, { cache: "no-store" });
      if (!res.ok) throw new Error(String(res.status));
      const data = (await res.json()) as { apps?: unknown };
      setApps(Array.isArray(data.apps) ? (data.apps as AppKeyRow[]) : []);
      setReadFailed(false);
    } catch {
      setReadFailed(true);
    }
  }, []);

  useEffect(() => {
    void load();
  }, [load]);

  const revoke = async (app: string) => {
    setRevoking(app);
    setFailure(null);
    try {
      const res = await fetch(ROUTE, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ action: "revoke", app }),
      });
      if (!res.ok) {
        const data = (await res.json().catch(() => ({}))) as { code?: unknown };
        setFailure(data.code === "owner_only" ? "ownerOnly" : "revokeFailed");
        return;
      }
      setConfirming(null);
      await load();
    } catch {
      setFailure("revokeFailed");
    } finally {
      setRevoking(null);
    }
  };

  const n = (v: number) => v.toLocaleString(locale);
  const when = (iso: string) => {
    const d = new Date(iso);
    return Number.isNaN(d.getTime()) ? iso : d.toLocaleString(locale, { dateStyle: "medium", timeStyle: "short" });
  };

  return (
    <Card testId="local-ai-app-keys-card" title={t("localModels.appKeys.title")} hint={t("localModels.appKeys.hint")} busy={revoking !== null}>
      {apps === null && !readFailed && <Pad><p className="k-small">{t("localModels.appKeys.loading")}</p></Pad>}
      {readFailed && <Pad testId="local-ai-app-keys-read-failed"><Note tone="warn" action={<Button small onClick={() => void load()}>{t("localModels.appKeys.retry")}</Button>}>{t("localModels.appKeys.readFailed")}</Note></Pad>}
      {apps !== null && !readFailed && apps.length === 0 && <Pad testId="local-ai-app-keys-empty"><p className="k-small">{t("localModels.appKeys.empty")}</p></Pad>}
      {apps !== null && !readFailed && apps.length > 0 && (
        <ul className="set-rows">
          {apps.map((a) => {
            const revoked = a.revokedAt !== null;
            const asked = confirming === a.app && !revoked;
            return (
              <li key={a.app}>
                <Row
                  wrap
                  testId={`local-ai-app-key-${a.app}`}
                  label={a.name}
                  help={(
                    <>
                      {t("localModels.appKeys.usage", { requests: n(a.usage.requests), prompt: n(a.usage.promptTokens), completion: n(a.usage.completionTokens) })}<br />
                      {a.usage.lastUsedAt ? t("localModels.appKeys.lastUsed", { when: when(a.usage.lastUsedAt) }) : t("localModels.appKeys.neverUsed")}
                      {asked && <b style={{ display: "block", marginTop: 4, color: "var(--k-ink)" }}>{t("localModels.appKeys.revokeQuestion", { name: a.name })}</b>}
                    </>
                  )}
                >
                  {!asked && <Status tone={revoked ? "bad" : "good"} testId={`local-ai-app-key-status-${a.app}`}>{t(revoked ? "localModels.appKeys.revoked" : "localModels.appKeys.active")}</Status>}
                  {!revoked && !asked && <Button small kind="quiet" testId={`local-ai-app-key-revoke-${a.app}`} aria-label={t("localModels.appKeys.revokeLabel", { name: a.name })} disabled={revoking !== null} onClick={() => { setConfirming(a.app); setFailure(null); }}>{t("localModels.appKeys.revoke")}</Button>}
                  {asked && (
                    <>
                      <Button small kind="danger" testId={`local-ai-app-key-revoke-confirm-${a.app}`} disabled={revoking !== null} onClick={() => void revoke(a.app)}>{t(revoking === a.app ? "localModels.appKeys.revoking" : "localModels.appKeys.revokeConfirm")}</Button>
                      <Button small kind="quiet" disabled={revoking !== null} onClick={() => setConfirming(null)}>{t("localModels.appKeys.cancel")}</Button>
                    </>
                  )}
                </Row>
              </li>
            );
          })}
        </ul>
      )}
      {failure && <Pad><Note tone="bad" testId="local-ai-app-keys-failure">{t(failure === "ownerOnly" ? "localModels.appKeys.ownerOnly" : "localModels.appKeys.revokeFailed")}</Note></Pad>}
    </Card>
  );
}
