"use client";

import { useCallback, useEffect, useState } from "react";

import { useT } from "@/lib/i18n";
import { Button, ButtonLink, Dialog, Note, Pad, Row, Section, Status } from "./kit";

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
  /** false: the card's flag is off and nothing is connected any more. */
  shown?: boolean;
}

const SCOPE_LABELS: [string, string][] = [
  ["https://www.googleapis.com/auth/calendar.readonly", "settings.googleConnect.scopeCalendarRead"],
  ["https://www.googleapis.com/auth/calendar.events", "settings.googleConnect.scopeCalendarEvents"],
  ["https://www.googleapis.com/auth/drive.file", "settings.googleConnect.scopeDrive"],
];

/** How often the card asks whether the sign-in in the other tab came back. */
const POLL_MS = 3000;

// SHAPE-CHECKED, not cast: a body without the fields is no answer.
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
 * box, and the card polls until it lands. Without ClawBox's Google client (and
 * no account connected here) it says that it is not available, with no button.
 */
export default function GoogleConnectPanel() {
  const { t } = useT();
  const [status, setStatus] = useState<GoogleConnectStatus | null>(null);
  const [asked, setAsked] = useState(false);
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
    void refresh().then((s) => {
      if (!alive) return;
      setAsked(true);
      if (s) setStatus(s);
    });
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

  if (status?.shown === false) return null;

  if (!status || (!status.configured && !status.connected)) {
    return (
      <Section testId="google-connect-panel" title={t("settings.googleConnect.title")} about={t("settings.googleConnect.hint")}>
        <Row icon="event" label={<span data-testid="google-connect-state">{t(status ? "set.connections.unavailable" : asked ? "set.noAnswer" : "set.home.checking")}</span>} />
      </Section>
    );
  }

  const scopes = SCOPE_LABELS.filter(([scope]) => status.scopes.includes(scope)).map(([, key]) => t(key));

  return (
    <Section testId="google-connect-panel" title={t("settings.googleConnect.title")} about={t("settings.googleConnect.hint")}>
      <Row
        wrap
        icon={status.connected ? "event_available" : "event"}
        label={<span data-testid="google-connect-state">{status.connected && status.email ? t("settings.googleConnect.connectedAs", { email: status.email }) : t("settings.googleConnect.notConnected")}</span>}
        help={(
          <>
            {status.connected && scopes.length > 0 && <span data-testid="google-connect-scopes">{scopes.join(" · ")}</span>}
            {!status.connected && status.pending && <span data-testid="google-connect-waiting">{t("settings.googleConnect.waiting")}</span>}
            {!status.connected && status.ownClient && <span data-testid="google-connect-own-client">{t("settings.googleConnect.ownClient")}</span>}
          </>
        )}
      >
        {status.connected && <Status tone="good">{t("connected")}</Status>}
        {authUrl && <ButtonLink small icon="open_in_new" href={authUrl} testId="google-connect-open">{t("settings.googleConnect.openLink")}</ButtonLink>}
        {status.connected
          ? <Button small kind="quiet" tone="bad" busy={busy} onClick={() => setConfirmDisconnect(status.email)} testId="google-connect-disconnect">{t(busy ? "settings.googleConnect.working" : "settings.googleConnect.disconnect")}</Button>
          : <Button small busy={busy} disabled={!status.configured || status.ownClient} onClick={() => void connect()} testId="google-connect-connect">{t(busy ? "settings.googleConnect.working" : "settings.googleConnect.connect")}</Button>}
      </Row>
      {failed !== null && <Pad><Note tone="bad" testId="google-connect-failed">{t("settings.googleConnect.failed")}{failed ? ` ${failed}` : ""}</Note></Pad>}
      <Dialog open={confirmDisconnect !== null} onClose={() => setConfirmDisconnect(null)} describedBy="google-connect-disconnect-warning" title={t("settings.googleConnect.disconnect")}
        actions={<><Button onClick={() => setConfirmDisconnect(null)}>{t("cancel")}</Button><Button kind="danger" onClick={() => { const email = confirmDisconnect; setConfirmDisconnect(null); if (email !== null) void disconnect(email); }}>{t("settings.googleConnect.disconnect")}</Button></>}>
        <p data-testid="google-connect-disconnect-account"><strong>{t("settings.googleConnect.connectedAs", { email: confirmDisconnect ?? "" })}</strong></p>
        <p id="google-connect-disconnect-warning" data-testid="google-connect-disconnect-warning">{t("settings.googleConnect.disconnectWarning")}</p>
      </Dialog>
    </Section>
  );
}
