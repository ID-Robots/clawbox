"use client";

import { useState } from "react";
import OwnPasswordCard from "@/components/OwnPasswordCard";
import TwoFactorCard from "@/components/TwoFactorCard";
import { Button, Buttons, Dialog, Note, Pad, PageHeader, SecretField, Section, Tag, Verdict } from "@/components/kit";
import type { PageProps } from "../SettingsPage";

/** The password of whoever is looking: the box's for the owner, their own for anybody else. */
export default function Password({ titleId, state, sessionUser }: PageProps) {
  const { t } = state;
  const other = sessionUser != null && sessionUser.isOwner === false;
  return (
    <>
      <PageHeader id={titleId} title={t("set.password")} about={other ? undefined : t("set.password.about")} />
      {other ? <div className="k-host"><OwnPasswordCard /></div> : <OwnerPassword state={state} />}
      {/* The second step of the owner's own sign-in (TASK-3114). */}
      {!other && <TwoFactorCard />}
    </>
  );
}

function OwnerPassword({ state }: Pick<PageProps, "state">) {
  const { t, tr, ownerPassword: pw } = state;
  const [seen, setSeen] = useState(false);
  const eye = (what: "Current" | "New" | "Confirm") => ({ show: t(`settings.security.show${what}Password`), hide: t(`settings.security.hide${what}Password`) });
  const apart = pw.sysPassword.length > 0 && pw.sysPasswordConfirm.length > 0 && pw.sysPassword !== pw.sysPasswordConfirm;
  return (
    <>
      {pw.trialPasswordPending && <Note live={false} testId="trial-password-hint">{t("settings.security.trialPasswordHint")}</Note>}
      {pw.trialPasswordUnread && <Note tone="warn" testId="trial-password-unread" action={<Button small onClick={() => pw.setTrialPasswordAsk((n) => n + 1)}>{t("settings.retry")}</Button>}>{tr("settings.security.trialPasswordUnread", "ClawBox could not check whether this trial still needs a password of yours.")}</Note>}
      {!pw.trialPasswordPending && (
        <Section title={t("set.password.step1")}>
          <Pad>
            <div className="k-join">
              <SecretField id="sys-current-password" quiet label={t("settings.security.currentPassword")} placeholder={t("settings.security.currentPassword")} {...eye("Current")} maxLength={128} autoComplete="current-password" disabled={pw.sysCurrentVerified} value={pw.sysCurrentPassword}
                onChange={(e) => { pw.setSysCurrentPassword(e.target.value); if (pw.sysCurrentVerified) pw.setSysCurrentVerified(false); pw.setSysPasswordStatus(null); }}
                onKeyDown={(e) => { if (e.key === "Enter" && !pw.sysCurrentVerified) { e.preventDefault(); void pw.verifyCurrentPassword(); } }} />
              {pw.sysCurrentVerified
                ? <Button icon="check" onClick={pw.resetSysPasswordForm} title={t("settings.security.clearAndReenter")} aria-label={t("settings.security.clearAndReenter")}>{t("settings.security.reenter")}</Button>
                : <Button kind="main" busy={pw.sysVerifying} disabled={!pw.sysCurrentPassword} onClick={() => void pw.verifyCurrentPassword()}>{pw.sysVerifying ? t("settings.security.checking") : t("set.password.next")}</Button>}
            </div>
          </Pad>
        </Section>
      )}
      {pw.sysPasswordUnlocked && (
        <Section title={t("set.password.step2")}>
          <Pad>
            <SecretField id="sys-new-password" label={t("settings.security.newPassword")} placeholder={t("settings.security.newPasswordPlaceholder")} {...eye("New")} maxLength={128} autoComplete="new-password" autoFocus value={pw.sysPassword} onChange={(e) => { pw.setSysPassword(e.target.value); pw.setSysPasswordStatus(null); }} />
            <SecretField id="sys-confirm-password" label={t("settings.security.confirmNewPassword")} {...eye("Confirm")} maxLength={128} autoComplete="new-password" error={apart ? t("settings.security.passwordsDontMatchYet") : undefined} value={pw.sysPasswordConfirm} onChange={(e) => { pw.setSysPasswordConfirm(e.target.value); pw.setSysPasswordStatus(null); }} />
            <Buttons><Button kind="main" busy={pw.sysPasswordSaving} disabled={pw.sysPassword.length < 8 || pw.sysPassword !== pw.sysPasswordConfirm} onClick={pw.requestSystemPasswordChange}>{pw.sysPasswordSaving ? t("settings.security.saving") : t("settings.security.updatePassword")}</Button></Buttons>
          </Pad>
        </Section>
      )}
      <Verdict said={pw.sysPasswordStatus} />
      <Dialog open={pw.sysPasswordConfirmOpen} onClose={pw.closeSystemPasswordConfirm} locked={pw.sysPasswordSaving} alert title={t("settings.security.confirmTitle")}
        actions={<><Button disabled={pw.sysPasswordSaving} onClick={pw.closeSystemPasswordConfirm}>{t("cancel")}</Button><Button kind="main" busy={pw.sysPasswordSaving} onClick={() => { pw.setSysPasswordConfirmOpen(false); void pw.saveSystemPassword(); }}>{pw.sysPasswordSaving ? t("settings.security.saving") : t("settings.security.confirmChange")}</Button></>}>
        <p>{t("settings.security.confirmBodyPrefix")} <strong>{t("settings.security.confirmBodyScope")}</strong>{t("settings.security.confirmBodySuffix")}</p>
        <div className="set-secret"><Tag>{t("settings.security.newPassword")}</Tag><span className="k-mono">{seen ? pw.sysPassword : "••••••••"}</span><Button kind="quiet" small only icon={seen ? "visibility_off" : "visibility"} aria-label={t(seen ? "settings.security.hidePassword" : "settings.security.revealPassword")} onClick={() => setSeen(!seen)} /></div>
      </Dialog>
    </>
  );
}
