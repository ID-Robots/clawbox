"use client";

import { useCallback, useEffect, useState } from "react";

import { ConfirmDialog } from "@/components/clawkeep-ui";
import { useT } from "@/lib/i18n";

// The route's shape, declared here rather than imported: the server module
// behind it spawns gog and writes token files, and a client component must not
// stand one import away from that graph (the PathGuardPanel precedent).
interface GoogleConnectStatus {
  configured: boolean;
  connected: boolean;
  email: string | null;
  scopes: string[];
  pending: boolean;
  ownClient: boolean;
}

const SCOPE_LABELS: [string, string][] = [
  ["https://www.googleapis.com/auth/calendar.readonly", "settings.googleConnect.scopeCalendarRead"],
  ["https://www.googleapis.com/auth/calendar.events", "settings.googleConnect.scopeCalendarEvents"],
  ["https://www.googleapis.com/auth/drive.file", "settings.googleConnect.scopeDrive"],
];

/** How often the card asks whether the sign-in in the other tab came back. */
const POLL_MS = 3000;

// SHAPE-CHECKED, not cast: a body without the fields hides the card.
function isStatus(body: unknown): body is GoogleConnectStatus {
  if (!body || typeof body !== "object") return false;
  const b = body as Record<string, unknown>;
  return typeof b.configured === "boolean" && typeof b.connected === "boolean"
    && (b.email === null || typeof b.email === "string") && Array.isArray(b.scopes)
    && typeof b.pending === "boolean" && typeof b.ownClient === "boolean";
}

function errorOf(body: unknown): string {
  const error = (body as { error?: unknown } | null)?.error;
  return typeof error === "string" ? error : "";
}

/**
 * "Connect Google" (TASK-1731): the owner's Google Calendar and Drive for the
 * assistant, through ClawBox's own Google client. One click opens Google's
 * consent in a new tab; the clawbox.com relay brings the answer back to this
 * box, and the card polls until it lands. Hidden until the box has ClawBox's
 * Google client (or still holds an account connected here).
 */
export default function GoogleConnectPanel() {
  const { t } = useT();
  const [status, setStatus] = useState<GoogleConnectStatus | null>(null);
  const [busy, setBusy] = useState(false);
  // The consent address, kept only when the browser refused to open the tab.
  const [authUrl, setAuthUrl] = useState<string | null>(null);
  // The route's own sentence for a refusal; "" for a failure without one.
  const [failed, setFailed] = useState<string | null>(null);
  // Disconnect revokes at Google, which every ClawBox shares: asked first, for
  // the account shown (its email), which the server checks is still the one connected.
  const [confirmDisconnect, setConfirmDisconnect] = useState<string | null>(null);

  const refresh = useCallback(async (): Promise<GoogleConnectStatus | null> => {
    try {
      const r = await fetch("/setup-api/google/connect", { cache: "no-store" });
      if (!r.ok) return null;
      const body: unknown = await r.json();
      return isStatus(body) ? body : null;
    } catch {
      return null;
    }
  }, []);

  useEffect(() => {
    let alive = true;
    void refresh().then((s) => { if (alive && s) setStatus(s); });
    return () => { alive = false; };
  }, [refresh]);

  // While a sign-in is out in the other tab, ask until it is back.
  const pending = status?.pending === true;
  useEffect(() => {
    if (!pending) return;
    let alive = true;
    const timer = setInterval(() => {
      void refresh().then((s) => {
        if (!alive || !s) return;
        setStatus(s);
        if (!s.pending) setAuthUrl(null);
      });
    }, POLL_MS);
    return () => { alive = false; clearInterval(timer); };
  }, [pending, refresh]);

  async function connect() {
    setBusy(true);
    setFailed(null);
    setAuthUrl(null);
    // Opened inside the click, before the await, or the browser blocks it.
    const tab = window.open("", "_blank");
    if (tab) tab.opener = null;
    try {
      const r = await fetch("/setup-api/google/connect/start", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: "{}",
      });
      const body: unknown = await r.json().catch(() => null);
      const url = (body as { url?: unknown } | null)?.url;
      if (!r.ok || typeof url !== "string") {
        tab?.close();
        setFailed(errorOf(body));
        return;
      }
      if (tab) tab.location.href = url;
      else setAuthUrl(url);
      const s = await refresh();
      if (s) setStatus(s);
    } catch {
      tab?.close();
      setFailed("");
    } finally {
      setBusy(false);
    }
  }

  async function disconnect(email: string) {
    setBusy(true);
    setFailed(null);
    try {
      const r = await fetch("/setup-api/google/connect/disconnect", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ email }),
      });
      const body: unknown = await r.json().catch(() => null);
      if (isStatus(body)) setStatus(body);
      if (!r.ok) setFailed(errorOf(body));
      // Another tab changed the account since this was asked: ask again, for the one connected now.
      if (r.status === 409 && (body as { code?: unknown } | null)?.code === "connection_changed" && isStatus(body) && body.email) {
        setConfirmDisconnect(body.email);
      }
    } catch {
      setFailed("");
    } finally {
      setBusy(false);
    }
  }

  if (!status || (!status.configured && !status.connected)) return null;

  const scopes = SCOPE_LABELS.filter(([scope]) => status.scopes.includes(scope)).map(([, key]) => t(key));

  return (
    <div
      className="rounded-2xl border border-[var(--border-subtle)] bg-[var(--surface-card)] p-5"
      data-testid="google-connect-panel"
    >
      <div className="flex items-center gap-2 mb-1">
        <span className="material-symbols-rounded text-[var(--coral-bright)]" style={{ fontSize: 18 }} aria-hidden="true">
          calendar_month
        </span>
        <h3 className="text-[10px] font-semibold text-[var(--text-muted)] uppercase tracking-widest">
          {t("settings.googleConnect.title")}
        </h3>
      </div>
      <p className="text-[11px] text-[var(--text-muted)] mb-4 leading-relaxed">{t("settings.googleConnect.hint")}</p>

      <div className="rounded-xl border border-white/[0.08] overflow-hidden">
        <div className="flex items-start gap-3 px-3 py-3">
          <span className="flex items-center justify-center w-9 h-9 rounded-lg shrink-0 bg-white/[0.06]" aria-hidden="true">
            <span
              className="material-symbols-rounded"
              style={{ fontSize: 20, color: status.connected ? "var(--coral-bright)" : "var(--text-muted)" }}
            >
              {status.connected ? "event_available" : "event"}
            </span>
          </span>
          <span className="flex-1 min-w-0">
            <span className="block text-sm text-[var(--text-primary)] font-medium truncate" data-testid="google-connect-state">
              {status.connected && status.email
                ? t("settings.googleConnect.connectedAs", { email: status.email })
                : t("settings.googleConnect.notConnected")}
            </span>
            {status.connected && scopes.length > 0 && (
              <span className="flex flex-wrap gap-1 mt-1.5" data-testid="google-connect-scopes">
                {scopes.map((label) => (
                  <span key={label} className="text-[10px] px-1.5 py-0.5 rounded bg-white/[0.06] text-[var(--text-secondary)]">
                    {label}
                  </span>
                ))}
              </span>
            )}
            {!status.connected && status.pending && (
              <span className="block text-[11px] text-[var(--text-secondary)] mt-1" data-testid="google-connect-waiting">
                {t("settings.googleConnect.waiting")}
              </span>
            )}
            {authUrl && (
              <a
                href={authUrl}
                target="_blank"
                rel="noopener noreferrer"
                className="block text-[11px] text-[var(--coral-bright)] mt-1 hover:underline"
                data-testid="google-connect-open"
              >
                {t("settings.googleConnect.openLink")}
              </a>
            )}
            {!status.connected && status.ownClient && (
              <span className="block text-[11px] text-[var(--text-secondary)] mt-1" data-testid="google-connect-own-client">
                {t("settings.googleConnect.ownClient")}
              </span>
            )}
            {failed !== null && (
              <span className="block text-[11px] text-[var(--amber-ink)] mt-1" data-testid="google-connect-failed">
                {t("settings.googleConnect.failed")}
                {failed ? ` ${failed}` : ""}
              </span>
            )}
          </span>
          {status.connected ? (
            <button
              type="button"
              disabled={busy}
              onClick={() => setConfirmDisconnect(status.email)}
              data-testid="google-connect-disconnect"
              className="shrink-0 px-3 py-1.5 rounded-lg bg-[var(--coral-bright)]/20 border border-[var(--coral-bright)]/40 text-xs font-semibold text-[var(--coral-bright)] cursor-pointer disabled:opacity-50"
            >
              {busy ? t("settings.googleConnect.working") : t("settings.googleConnect.disconnect")}
            </button>
          ) : (
            <button
              type="button"
              disabled={busy || !status.configured || status.ownClient}
              onClick={() => void connect()}
              data-testid="google-connect-connect"
              className="shrink-0 px-3 py-1.5 rounded-lg bg-[var(--coral-bright)] hover:bg-orange-500 disabled:opacity-50 disabled:cursor-not-allowed text-xs font-semibold text-white transition-colors border-none cursor-pointer"
            >
              {busy ? t("settings.googleConnect.working") : t("settings.googleConnect.connect")}
            </button>
          )}
        </div>
      </div>
      {confirmDisconnect !== null && (
        <ConfirmDialog
          title={t("settings.googleConnect.disconnect")}
          body={(
            <>
              <p className="mb-2 font-medium" data-testid="google-connect-disconnect-account">
                {t("settings.googleConnect.connectedAs", { email: confirmDisconnect })}
              </p>
              <p id="google-connect-disconnect-warning" data-testid="google-connect-disconnect-warning">{t("settings.googleConnect.disconnectWarning")}</p>
            </>
          )}
          describedBy="google-connect-disconnect-warning"
          confirmLabel={t("settings.googleConnect.disconnect")}
          danger
          onCancel={() => setConfirmDisconnect(null)}
          onConfirm={() => {
            setConfirmDisconnect(null);
            void disconnect(confirmDisconnect);
          }}
        />
      )}
    </div>
  );
}
