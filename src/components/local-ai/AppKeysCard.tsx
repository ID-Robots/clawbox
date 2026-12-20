"use client";

import { useCallback, useEffect, useState } from "react";
import { useT } from "@/lib/i18n";
import { BUTTON, CARD, CardHeading } from "@/components/local-ai/ui";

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
    <section className={CARD} data-testid="local-ai-app-keys-card" aria-busy={revoking !== null}>
      <CardHeading title={t("localModels.appKeys.title")} hint={t("localModels.appKeys.hint")} />

      {apps === null && !readFailed && (
        <p className="px-4 pb-4 text-xs text-[var(--text-secondary)]">{t("localModels.appKeys.loading")}</p>
      )}

      {readFailed && (
        <div className="px-4 pb-4 flex items-center justify-between gap-3" data-testid="local-ai-app-keys-read-failed">
          <p role="status" className="text-xs text-red-300">{t("localModels.appKeys.readFailed")}</p>
          <button type="button" className={BUTTON} onClick={() => void load()}>
            {t("localModels.appKeys.retry")}
          </button>
        </div>
      )}

      {apps !== null && !readFailed && apps.length === 0 && (
        <p className="px-4 pb-4 text-xs text-[var(--text-secondary)]" data-testid="local-ai-app-keys-empty">
          {t("localModels.appKeys.empty")}
        </p>
      )}

      {apps !== null && !readFailed && apps.length > 0 && (
        <ul className="divide-y divide-white/[0.06] border-t border-white/[0.06]">
          {apps.map((a) => {
            const revoked = a.revokedAt !== null;
            return (
              <li key={a.app} className="px-4 py-3 flex items-start justify-between gap-3" data-testid={`local-ai-app-key-${a.app}`}>
                <div className="min-w-0 space-y-0.5 text-xs text-[var(--text-secondary)]">
                  <p className="flex items-center gap-2 text-sm text-[var(--text-primary)]">
                    <span className="truncate">{a.name}</span>
                    <span
                      className={`text-[10px] px-1.5 py-0.5 rounded-md border shrink-0 ${revoked ? "border-red-500/40 text-red-300" : "border-emerald-500/40 text-emerald-300"}`}
                      data-testid={`local-ai-app-key-status-${a.app}`}
                    >
                      {revoked ? t("localModels.appKeys.revoked") : t("localModels.appKeys.active")}
                    </span>
                  </p>
                  <p>
                    {t("localModels.appKeys.usage", {
                      requests: n(a.usage.requests),
                      prompt: n(a.usage.promptTokens),
                      completion: n(a.usage.completionTokens),
                    })}
                  </p>
                  <p>
                    {a.usage.lastUsedAt
                      ? t("localModels.appKeys.lastUsed", { when: when(a.usage.lastUsedAt) })
                      : t("localModels.appKeys.neverUsed")}
                  </p>
                  {confirming === a.app && !revoked && (
                    <p className="text-[var(--text-primary)]">{t("localModels.appKeys.revokeQuestion", { name: a.name })}</p>
                  )}
                </div>
                {!revoked && (
                  <div className="flex flex-wrap justify-end gap-2 shrink-0">
                    {confirming !== a.app ? (
                      <button
                        type="button"
                        className={BUTTON}
                        data-testid={`local-ai-app-key-revoke-${a.app}`}
                        aria-label={t("localModels.appKeys.revokeLabel", { name: a.name })}
                        disabled={revoking !== null}
                        onClick={() => { setConfirming(a.app); setFailure(null); }}
                      >
                        {t("localModels.appKeys.revoke")}
                      </button>
                    ) : (
                      <>
                        <button
                          type="button"
                          className={`${BUTTON} border-red-500/40 text-red-300`}
                          data-testid={`local-ai-app-key-revoke-confirm-${a.app}`}
                          disabled={revoking !== null}
                          onClick={() => void revoke(a.app)}
                        >
                          {revoking === a.app ? t("localModels.appKeys.revoking") : t("localModels.appKeys.revokeConfirm")}
                        </button>
                        <button type="button" className={BUTTON} disabled={revoking !== null} onClick={() => setConfirming(null)}>
                          {t("localModels.appKeys.cancel")}
                        </button>
                      </>
                    )}
                  </div>
                )}
              </li>
            );
          })}
        </ul>
      )}

      {failure && (
        <p role="alert" className="px-4 pb-4 pt-2 text-xs text-red-300" data-testid="local-ai-app-keys-failure">
          {failure === "ownerOnly" ? t("localModels.appKeys.ownerOnly") : t("localModels.appKeys.revokeFailed")}
        </p>
      )}
    </section>
  );
}
