"use client";

import { useCallback, useEffect, useState } from "react";
import { readTrialPasswordPending } from "@/lib/trial-client";
import type { SettingsContext } from "./context";

/** The box's own password: check the current one, set the new one, confirm. Moved as it was from SettingsApp (TASK-3907). */
export function useOwnerPassword({ t, page }: SettingsContext) {
  const [sysCurrentPassword, setSysCurrentPassword] = useState("");
  const [sysCurrentVerified, setSysCurrentVerified] = useState(false);
  // A trial VM's owner, signed in by the one-time link, has no password of
  // their own yet (TASK-3117): the card asks for a new one without the
  // current one. Asked only in a browser the trial link signed in.
  // Asked again each time System opens, so a read that failed once (it
  // answers null) is not the last word; a confirmed "no" drops the cookie
  // and asks nothing more.
  const [trialPasswordPending, setTrialPasswordPending] = useState(false);
  // A read that failed is not a "no": the card says so and offers to ask again.
  const [trialPasswordUnread, setTrialPasswordUnread] = useState(false);
  const [trialPasswordAsk, setTrialPasswordAsk] = useState(0);
  useEffect(() => {
    if (page !== "password") return;
    let live = true;
    void readTrialPasswordPending().then((pending) => {
      if (!live) return;
      // A failed read changes nothing the card already knew.
      if (pending !== null) setTrialPasswordPending(pending);
      setTrialPasswordUnread(pending === null);
    });
    return () => { live = false; };
  }, [page, trialPasswordAsk]);
  const sysPasswordUnlocked = sysCurrentVerified || trialPasswordPending;
  const [sysVerifying, setSysVerifying] = useState(false);
  const [sysPassword, setSysPassword] = useState("");
  const [sysPasswordConfirm, setSysPasswordConfirm] = useState("");
  const [sysPasswordShow, setSysPasswordShow] = useState(false);
  const [sysNewShow, setSysNewShow] = useState(false);
  const [sysConfirmShow, setSysConfirmShow] = useState(false);
  const [sysPasswordSaving, setSysPasswordSaving] = useState(false);
  const [sysPasswordStatus, setSysPasswordStatus] = useState<{ type: "success" | "error"; message: string } | null>(null);
  const [sysPasswordConfirmOpen, setSysPasswordConfirmOpen] = useState(false);
  const [sysPasswordConfirmReveal, setSysPasswordConfirmReveal] = useState(false);
  const closeSystemPasswordConfirm = useCallback(() => {
    if (!sysPasswordSaving) setSysPasswordConfirmOpen(false);
  }, [sysPasswordSaving]);
  const verifyCurrentPassword = async () => {
    if (!sysCurrentPassword) return;
    setSysVerifying(true);
    setSysPasswordStatus(null);
    try {
      const r = await fetch("/setup-api/system/credentials/verify", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ password: sysCurrentPassword }),
      });
      const d = await r.json().catch(() => ({}));
      if (!r.ok) throw new Error(d.error || t("settings.security.verificationFailed"));
      setSysCurrentVerified(true);
    } catch (err) {
      setSysCurrentVerified(false);
      setSysPasswordStatus({ type: "error", message: err instanceof Error ? err.message : t("settings.security.verificationFailed") });
    } finally {
      setSysVerifying(false);
    }
  };
  const resetSysPasswordForm = () => {
    setSysCurrentPassword(""); setSysCurrentVerified(false);
    setSysPassword(""); setSysPasswordConfirm("");
    setSysPasswordStatus(null);
    setSysPasswordConfirmOpen(false); setSysPasswordConfirmReveal(false);
  };
  const validateNewPassword = (): string | null => {
    if (sysPassword.length < 8) return t("settings.security.errorTooShort");
    if (sysPassword !== sysPasswordConfirm) return t("settings.security.errorMismatch");
    if (sysPassword === sysCurrentPassword) return t("settings.security.errorSameAsCurrent");
    if (/[\r\n\x00-\x1f\x7f]/.test(sysPassword)) return t("settings.security.errorInvalidChars");
    return null;
  };

  const requestSystemPasswordChange = () => {
    if (!sysPasswordUnlocked) return;
    const err = validateNewPassword();
    if (err) { setSysPasswordStatus({ type: "error", message: err }); return; }
    setSysPasswordStatus(null);
    setSysPasswordConfirmReveal(false);
    setSysPasswordConfirmOpen(true);
  };

  const saveSystemPassword = async () => {
    if (!sysPasswordUnlocked) return;
    const err = validateNewPassword();
    if (err) { setSysPasswordStatus({ type: "error", message: err }); return; }
    setSysPasswordSaving(true);
    setSysPasswordStatus(null);
    try {
      const r = await fetch("/setup-api/system/credentials", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(trialPasswordPending ? { password: sysPassword } : { currentPassword: sysCurrentPassword, password: sysPassword }),
      });
      const d = await r.json().catch(() => ({}));
      if (!r.ok) throw new Error(d.error || t("settings.security.failed"));
      setTrialPasswordPending(false);
      resetSysPasswordForm();
      setSysPasswordStatus({ type: "success", message: t("settings.security.updateSuccess") });
    } catch (err) {
      setSysPasswordStatus({ type: "error", message: err instanceof Error ? err.message : t("settings.security.failed") });
    } finally {
      setSysPasswordSaving(false);
    }
  };

  return {
    sysCurrentPassword,
    setSysCurrentPassword,
    sysCurrentVerified,
    setSysCurrentVerified,
    trialPasswordPending,
    setTrialPasswordPending,
    trialPasswordUnread,
    setTrialPasswordUnread,
    trialPasswordAsk,
    setTrialPasswordAsk,
    sysPasswordUnlocked,
    sysVerifying,
    setSysVerifying,
    sysPassword,
    setSysPassword,
    sysPasswordConfirm,
    setSysPasswordConfirm,
    sysPasswordShow,
    setSysPasswordShow,
    sysNewShow,
    setSysNewShow,
    sysConfirmShow,
    setSysConfirmShow,
    sysPasswordSaving,
    setSysPasswordSaving,
    sysPasswordStatus,
    setSysPasswordStatus,
    sysPasswordConfirmOpen,
    setSysPasswordConfirmOpen,
    sysPasswordConfirmReveal,
    setSysPasswordConfirmReveal,
    closeSystemPasswordConfirm,
    verifyCurrentPassword,
    resetSysPasswordForm,
    validateNewPassword,
    requestSystemPasswordChange,
    saveSystemPassword,
  };
}
