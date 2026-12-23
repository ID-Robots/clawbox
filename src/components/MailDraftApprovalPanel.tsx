"use client";

// Settings → Email → Send approved drafts.
//
// Where an e-mail draft the person approved in the chat is sent from: the
// address of the send service on this ClawBox and the one header ClawBox
// authenticates to it with (src/lib/mail-draft-approval-config.ts). The
// owner's alone — the route answers anyone else 403, and this panel then draws
// nothing. The header value is write-only: once saved, the panel only knows
// that there is one.

import { useCallback, useEffect, useState } from "react";
import { useT } from "@/lib/i18n";
import { Button, Buttons, Check, Field, Fold, Note, Pad, SecretField } from "./kit";

const ROUTE = "/setup-api/email/draft-approval";

/** Examples, not words: a header name and the shape of a bearer value are the same in every language. */
const AUTH_HEADER_EXAMPLE = "Authorization";
const AUTH_VALUE_EXAMPLE = "Bearer …";
const SAVED_VALUE_MASK = "••••••••";

interface Snapshot {
  enabled: boolean;
  endpoint: string | null;
  authHeader: string;
  hasAuth: boolean;
  active: boolean;
  /** The route could not read this box's settings: the rest are defaults, not what is saved. */
  unknown?: boolean;
}

type Note = { kind: "ok" | "error"; text: string } | null;

function isSnapshot(value: unknown): value is Snapshot {
  const v = value as Partial<Snapshot> | null;
  return typeof v === "object" && v !== null && typeof v.enabled === "boolean" && typeof v.authHeader === "string";
}

export default function MailDraftApprovalPanel() {
  const { t } = useT();
  const [snapshot, setSnapshot] = useState<Snapshot | null>(null);
  const [endpoint, setEndpoint] = useState("");
  const [authHeader, setAuthHeader] = useState("");
  const [authValue, setAuthValue] = useState("");
  const [busy, setBusy] = useState(false);
  const [note, setNote] = useState<Note>(null);
  const [unread, setUnread] = useState(false);

  const adopt = useCallback((next: Snapshot) => {
    setSnapshot(next);
    setEndpoint(next.endpoint ?? "");
    setAuthHeader(next.authHeader);
    setAuthValue("");
  }, []);

  /**
   * Reads the setting, and says whether the panel can be drawn from the answer.
   *
   * A REFUSAL AND A FAILURE ARE NOT THE SAME THING. 401, 403 and 404 mean this
   * is not this person's panel (a member of staff) or this box has no such
   * route: nothing to show and nothing to retry, so the panel stays away. Any
   * other answer — a 503 from a box still starting, a dropped connection, a
   * body that is not the setting — is a read that FAILED, and the owner is
   * shown that with a Retry rather than an empty space where the setting was.
   */
  const read = useCallback(async (live: () => boolean = () => true) => {
    try {
      const res = await fetch(ROUTE, { cache: "no-store" });
      if (res.status === 401 || res.status === 403 || res.status === 404) {
        if (live()) setUnread(false);
        return;
      }
      if (!res.ok) {
        if (live()) setUnread(true);
        return;
      }
      const json: unknown = await res.json();
      if (!live()) return;
      // `unknown: true` is the route saying it could not read the settings: the
      // fields it sends are fallbacks, so it is a failed read like any other —
      // never shown as what is saved.
      if (isSnapshot(json) && json.unknown !== true) {
        adopt(json);
        setUnread(false);
      } else {
        setUnread(true);
      }
    } catch {
      if (live()) setUnread(true);
    }
  }, [adopt]);

  useEffect(() => {
    let live = true;
    void read(() => live);
    return () => { live = false; };
  }, [read]);

  /** The same read again, on the owner's press: what it answers replaces the panel. */
  const retry = useCallback(async () => {
    setBusy(true);
    try {
      await read();
    } finally {
      setBusy(false);
    }
  }, [read]);

  const send = useCallback(async (method: "POST" | "DELETE", body?: Record<string, unknown>) => {
    setBusy(true);
    setNote(null);
    try {
      const res = await fetch(ROUTE, {
        method,
        headers: body ? { "content-type": "application/json" } : undefined,
        body: body ? JSON.stringify(body) : undefined,
        cache: "no-store",
      });
      const json = (await res.json().catch(() => ({}))) as Record<string, unknown>;
      if (!res.ok) {
        setNote({ kind: "error", text: t("settings.email.draftApproval.failed", { error: typeof json.error === "string" ? json.error : String(res.status) }) });
        return null;
      }
      return json;
    } catch {
      setNote({ kind: "error", text: t("settings.email.draftApproval.failed", { error: "network" }) });
      return null;
    } finally {
      setBusy(false);
    }
  }, [t]);

  const save = useCallback(async (enabled?: boolean) => {
    const body: Record<string, unknown> = {
      endpoint: endpoint.trim() || null,
      authHeader: authHeader.trim() || null,
    };
    if (authValue.trim()) body.authValue = authValue.trim();
    if (enabled !== undefined) body.enabled = enabled;
    const json = await send("POST", body);
    if (json && isSnapshot(json)) {
      adopt(json);
      setNote({ kind: "ok", text: t("settings.email.draftApproval.saved") });
    }
  }, [endpoint, authHeader, authValue, send, adopt, t]);

  /**
   * The enabled checkbox. Switching ON saves what is typed, as Save does — the
   * first address may be in the field. Switching OFF sends only that: the
   * fields can hold an address the route would refuse, and turning sending off
   * must not wait on it, nor throw away what is typed and not saved.
   */
  const toggle = useCallback(async (enabled: boolean) => {
    if (enabled) {
      await save(true);
      return;
    }
    const json = await send("POST", { enabled: false });
    if (json && isSnapshot(json)) {
      setSnapshot(json);
      setNote({ kind: "ok", text: t("settings.email.draftApproval.saved") });
    }
  }, [save, send, t]);

  const test = useCallback(async () => {
    const json = await send("POST", { action: "test" });
    if (!json) return;
    const result = json.result;
    if (result === "ok") setNote({ kind: "ok", text: t("settings.email.draftApproval.testOk") });
    else if (result === "auth") setNote({ kind: "error", text: t("settings.email.draftApproval.testAuth") });
    else if (result === "unreachable") setNote({ kind: "error", text: t("settings.email.draftApproval.testUnreachable") });
    else setNote({ kind: "error", text: t("settings.email.draftApproval.testBad") });
  }, [send, t]);

  const remove = useCallback(async () => {
    const json = await send("DELETE");
    if (json && isSnapshot(json)) adopt(json);
  }, [send, adopt]);

  if (!snapshot) {
    // Nothing read, and nothing to retry: not this person's panel.
    if (!unread) return null;
    return (
      <div data-testid="settings-email-draft-approval">
        <Note tone="bad" live={false} title={t("settings.email.draftApproval.title")} action={<Button small busy={busy} onClick={() => { void retry(); }} testId="settings-email-draft-approval-retry">{t("settings.email.draftApproval.readRetry")}</Button>}>
          <p role="status" data-testid="settings-email-draft-approval-note">{t("settings.email.draftApproval.readFailed")}</p>
        </Note>
      </div>
    );
  }

  // The fields are locked while a request is on its way: the answer to a save or a remove
  // replaces them with what the server holds, so a word typed meanwhile (a new credential
  // above all) would be thrown away unsaved.
  return (
    <Fold keep icon="outgoing_mail" title={t("settings.email.draftApproval.title")} about={snapshot.enabled ? t("settings.email.draftApproval.enabled") : undefined} testId="settings-email-draft-approval" buttonTestId="settings-email-draft-approval-open">
      <Pad>
        <p className="k-small">{t("settings.email.draftApproval.desc")}</p>
        <div className="set-flush"><Check on={snapshot.enabled} disabled={busy || (!snapshot.endpoint && !endpoint.trim())} onChange={(on) => { void toggle(on); }} label={t("settings.email.draftApproval.enabled")} testId="settings-email-draft-approval-toggle" /></div>
        <Field type="url" label={t("settings.email.draftApproval.endpoint")} help={t("settings.email.draftApproval.endpointHint")} value={endpoint} onChange={(e) => setEndpoint(e.target.value)} disabled={busy} placeholder="http://127.0.0.1:8790" autoComplete="off" spellCheck={false} testId="settings-email-draft-approval-endpoint" />
        <Field label={t("settings.email.draftApproval.authHeader")} value={authHeader} onChange={(e) => setAuthHeader(e.target.value)} disabled={busy} placeholder={AUTH_HEADER_EXAMPLE} autoComplete="off" spellCheck={false} testId="settings-email-draft-approval-auth-header" />
        <SecretField show={t("set.show")} hide={t("set.hide")} label={t("settings.email.draftApproval.authValue")} help={snapshot.hasAuth ? t("settings.email.draftApproval.authValueSaved") : undefined} value={authValue} onChange={(e) => setAuthValue(e.target.value)} disabled={busy} placeholder={snapshot.hasAuth ? SAVED_VALUE_MASK : AUTH_VALUE_EXAMPLE} testId="settings-email-draft-approval-auth-value" />
        <Buttons>
          <Button busy={busy} onClick={() => { void save(); }} testId="settings-email-draft-approval-save">{t("settings.email.draftApproval.save")}</Button>
          <Button kind="quiet" disabled={busy || !snapshot.endpoint} onClick={() => { void test(); }} testId="settings-email-draft-approval-test">{t("settings.email.draftApproval.test")}</Button>
          {(snapshot.endpoint || snapshot.hasAuth) && <Button kind="quiet" tone="bad" disabled={busy} onClick={() => { void remove(); }} testId="settings-email-draft-approval-remove">{t("settings.email.draftApproval.remove")}</Button>}
        </Buttons>
        {/* There before there is anything to say: a status region that appears with its text already inside is often not announced. */}
        <p role="status" className={note ? "k-help" : "k-sr"} data-bad={note?.kind === "error" ? "" : undefined} data-testid="settings-email-draft-approval-note">{note?.text}</p>
      </Pad>
    </Fold>
  );
}
