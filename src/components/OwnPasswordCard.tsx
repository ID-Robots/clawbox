"use client";

import { useState } from "react";

import { useT } from "@/lib/i18n";
import { USER_PASSWORD_MAX, USER_PASSWORD_MIN } from "@/lib/username-rules";
import { Button, Buttons, Note, Pad, SecretField, Section } from "./kit";

// Settings → Account for a signed-in ClawBox user who is not the owner: their
// OWN Linux password (POST /setup-api/users/me/password). The owner's password
// is the box's and lives in Settings → System; this card is never drawn for
// the owner (SettingsApp's `sectionShown`).

/** The route's refusal codes, each with the line the person reads. */
const ERROR_KEYS: Record<string, string> = {
  sessions_not_ended: "users.password.errSessions",
  wrong_password: "users.password.errWrong",
  invalid_password: "users.password.errInvalid",
  too_many_attempts: "users.password.errTooMany",
  password_change_unavailable: "users.password.errUnavailable",
};

type Status = { type: "ok" | "error"; key: string } | null;


export default function OwnPasswordCard() {
  const { t } = useT();
  const [current, setCurrent] = useState("");
  const [next, setNext] = useState("");
  const [confirm, setConfirm] = useState("");
  const [saving, setSaving] = useState(false);
  const [status, setStatus] = useState<Status>(null);

  const tooShort = next.length > 0 && next.length < USER_PASSWORD_MIN;
  const mismatch = confirm.length > 0 && next !== confirm;
  const ready = current.length > 0 && next.length >= USER_PASSWORD_MIN && next === confirm && !saving;

  async function submit(e: React.FormEvent) {
    e.preventDefault();
    if (!ready) return;
    setSaving(true);
    setStatus(null);
    try {
      const res = await fetch("/setup-api/users/me/password", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ currentPassword: current, password: next }),
      });
      const body = (await res.json().catch(() => null)) as { code?: unknown } | null;
      if (res.ok) {
        setCurrent("");
        setNext("");
        setConfirm("");
        setStatus({ type: "ok", key: "users.password.saved" });
        return;
      }
      const code = typeof body?.code === "string" ? body.code : "";
      setStatus({ type: "error", key: ERROR_KEYS[code] ?? "users.password.errFailed" });
    } catch {
      setStatus({ type: "error", key: "users.password.errFailed" });
    } finally {
      setSaving(false);
    }
  }

  return (
    <form onSubmit={submit} data-testid="own-password-card">
      <Section>
        <Pad>
          <p className="k-small">{t("users.password.hint")}</p>
          <SecretField id="own-password-current" label={t("users.password.current")} show={t("login.showPassword")} hide={t("login.hidePassword")} autoComplete="current-password" value={current} onChange={(e) => { setCurrent(e.target.value); setStatus(null); }} />
          <SecretField id="own-password-new" label={t("users.password.new")} show={t("login.showPassword")} hide={t("login.hidePassword")} autoComplete="new-password" maxLength={USER_PASSWORD_MAX} value={next} error={tooShort ? t("users.password.errInvalid", { min: USER_PASSWORD_MIN, max: USER_PASSWORD_MAX }) : undefined} onChange={(e) => { setNext(e.target.value); setStatus(null); }} />
          <SecretField id="own-password-confirm" label={t("users.password.confirm")} show={t("login.showPassword")} hide={t("login.hidePassword")} autoComplete="new-password" maxLength={USER_PASSWORD_MAX} value={confirm} error={mismatch ? t("users.password.errMismatch") : undefined} onChange={(e) => { setConfirm(e.target.value); setStatus(null); }} />
          <Buttons><Button type="submit" kind="main" busy={saving} disabled={!ready} testId="own-password-save">{saving ? t("users.password.saving") : t("users.password.save")}</Button></Buttons>
          {status && <Note tone={status.type === "ok" ? "good" : "bad"} testId="own-password-status">{t(status.key, { min: USER_PASSWORD_MIN, max: USER_PASSWORD_MAX })}</Note>}
        </Pad>
      </Section>
    </form>
  );
}
