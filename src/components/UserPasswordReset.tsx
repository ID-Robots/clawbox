"use client";

// Settings → System → Users: the owner sets a new password for another user
// who forgot theirs (TASK-2377). `POST /setup-api/users/password` ends every
// session of theirs first, then changes the password through the root-owned
// helper; this form only collects the new password twice.

import { useState } from "react";
import { useT } from "@/lib/i18n";
import { Button, Buttons, Note, SecretField } from "./kit";
import { USER_PASSWORD_MAX, USER_PASSWORD_MIN } from "@/lib/username-rules";

const ERROR_KEYS: Record<string, string> = {
  invalid_password: "users.errPassword",
  password_change_unavailable: "users.errResetUnavailable",
  owner_only: "users.errOwnerOnly",
  unknown_user: "users.errNotFound",
  password_changing: "users.errResetBusy",
};

export default function UserPasswordReset({ username, onDone, onCancel, onBusyChange }: {
  username: string;
  /** Told when a reset starts and ends, so the panel holds its other actions meanwhile. */
  onBusyChange?: (busy: boolean) => void;
  /** Called after the password was reset. */
  onDone: () => void;
  onCancel: () => void;
}) {
  const { t } = useT();
  const [password, setPassword] = useState("");
  const [confirm, setConfirm] = useState("");
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const tooShort = password.length > 0 && password.length < USER_PASSWORD_MIN;
  const mismatch = confirm.length > 0 && confirm !== password;
  const canSave = !saving && password.length >= USER_PASSWORD_MIN && confirm === password;

  const submit = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!canSave) return;
    setSaving(true);
    onBusyChange?.(true);
    setError(null);
    try {
      const res = await fetch("/setup-api/users/password", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ username, password }),
      });
      if (res.ok) {
        onDone();
        return;
      }
      const data = (await res.json().catch(() => null)) as { code?: unknown } | null;
      const code = typeof data?.code === "string" ? data.code : "";
      setError(ERROR_KEYS[code] ?? "users.errResetFailed");
    } catch {
      setError("users.errResetFailed");
    } finally {
      setSaving(false);
      onBusyChange?.(false);
    }
  };

  return (
    <form onSubmit={submit} className="set-stack" data-testid={`users-reset-${username}`} noValidate>
      <div><p className="k-row-label">{t("users.resetTitle", { name: username })}</p><p className="k-small">{t("users.resetHint")}</p></div>
      <SecretField label={t("users.password")} show={t("login.showPassword")} hide={t("login.hidePassword")} value={password} autoComplete="new-password" maxLength={USER_PASSWORD_MAX} error={tooShort ? t("users.errPassword", { min: USER_PASSWORD_MIN }) : undefined}
        onChange={(e) => { setPassword(e.target.value); setError(null); }} testId={`users-reset-password-${username}`} />
      <SecretField label={t("users.confirmPassword")} show={t("login.showPassword")} hide={t("login.hidePassword")} value={confirm} autoComplete="new-password" maxLength={USER_PASSWORD_MAX} error={mismatch ? t("users.errMismatch") : undefined}
        onChange={(e) => { setConfirm(e.target.value); setError(null); }} testId={`users-reset-confirm-${username}`} />
      {error && <Note tone="bad">{t(error, { min: USER_PASSWORD_MIN })}</Note>}
      <Buttons>
        <Button type="submit" busy={saving} disabled={!canSave} testId={`users-reset-save-${username}`}>{t(saving ? "users.resetting" : "users.resetSave")}</Button>
        <Button kind="quiet" onClick={onCancel} disabled={saving}>{t("users.cancel")}</Button>
      </Buttons>
    </form>
  );
}
