"use client";

import { useState } from "react";
import { createPortal } from "react-dom";
import { Button, DangerZone, Dialog, Field, Note, PageHeader, Row, SecretField, Section } from "@/components/kit";
import { FACTORY_RESET_CONFIRMATION, isFactoryResetConfirmed } from "@/lib/factory-reset";
import { useModalDialog } from "@/hooks/useModalDialog";
import type { PageProps } from "../SettingsPage";
import { usePower } from "../state/use-power";
import WaitScreen from "../WaitScreen";

/** Restart, switch off, and, well apart from both, erase everything. */
export default function Power({ titleId, state, sessionUser }: PageProps) {
  const { t, reset } = state;
  const power = usePower(t);
  // Nothing under it can be used, and nothing sends it away: Escape stops here.
  const awayRef = useModalDialog<HTMLDivElement>({ open: power.phase !== null, onClose: () => {} });
  const [ask, setAsk] = useState<"restart" | "shutdown" | null>(null);
  const owner = sessionUser?.isOwner !== false;
  const { resetPhase: phase } = reset;
  const steps = [
    { id: "erase", label: t("settings.erasingSettings"), status: phase === "waiting" ? "running" as const : "completed" as const },
    { id: "reconnect", label: t("settings.waitingOnline"), status: phase === "reconnecting" ? "running" as const : phase === "done" ? "completed" as const : "pending" as const },
    { id: "setup", label: t("settings.startingSetup"), status: phase === "done" ? "running" as const : "pending" as const },
  ];
  const dots = ".".repeat(reset.resetDots);
  return (
    <>
      <PageHeader id={titleId} title={t("set.power")} about={t("set.power.about")} />
      {power.error && <Note tone="bad">{power.error}</Note>}
      <Section>
        <Row label={t("set.power.restart")} help={t("set.power.restartHelp")} wrap><Button kind="main" icon="restart_alt" onClick={() => setAsk("restart")} testId="settings-restart">{t("tray.restart")}</Button></Row>
        <Row label={t("set.power.off")} help={t("set.power.offHelp")} wrap><Button icon="power_settings_new" onClick={() => setAsk("shutdown")} testId="settings-shutdown">{t("tray.shutDown")}</Button></Row>
      </Section>
      {/* The box refuses everyone but the owner; nobody else is shown it. */}
      {owner && (
        <div id="set-erase">
          <DangerZone title={t("set.power.danger")}>
            <Row label={t("set.power.erase")} help={t("set.power.eraseHelp")} wrap><Button tone="bad" onClick={() => reset.setResetConfirm(true)} testId="settings-factory-reset" aria-label={t("settings.factoryReset")}>{t("set.power.eraseDo")}</Button></Row>
          </DangerZone>
        </div>
      )}

      <Dialog open={ask !== null} onClose={() => setAsk(null)} title={t(ask === "shutdown" ? "set.power.offAsk" : "set.power.restartAsk")} testId="settings-power-ask"
        actions={<><Button onClick={() => setAsk(null)}>{t("cancel")}</Button><Button kind={ask === "shutdown" ? "danger" : "main"} onClick={() => { const what = ask; setAsk(null); if (what) void power.start(what); }} testId="settings-power-yes">{t(ask === "shutdown" ? "tray.shutDown" : "tray.restart")}</Button></>}>
        <p>{t(ask === "shutdown" ? "set.power.offBody" : "set.power.restartBody")}</p>
      </Dialog>
      <Dialog open={reset.resetConfirm && !reset.resetting} onClose={reset.closeResetConfirm} locked={reset.resetSubmitting} title={t("settings.factoryResetTitle")}
        actions={<><Button disabled={reset.resetSubmitting} onClick={reset.closeResetConfirm}>{t("cancel")}</Button><Button kind="danger" busy={reset.resetSubmitting} disabled={!reset.resetPassword || !isFactoryResetConfirmed(reset.resetTyped)} onClick={() => void reset.resetSetup()}>{reset.resetSubmitting ? `${t("settings.resetting")}…` : t("settings.reset")}</Button></>}>
        <p>{t("settings.factoryResetDesc")}</p>
        <SecretField id="factory-reset-password" label={t("settings.security.currentPassword")} show={t("login.showPassword")} hide={t("login.hidePassword")} autoComplete="current-password" value={reset.resetPassword} onChange={(e) => { reset.setResetPassword(e.target.value); reset.setResetError(null); }} />
        <Field id="factory-reset-confirm" label={t("settings.factoryResetTypeToConfirm", { word: FACTORY_RESET_CONFIRMATION })} autoComplete="off" spellCheck={false} placeholder={FACTORY_RESET_CONFIRMATION} value={reset.resetTyped} onChange={(e) => { reset.setResetTyped(e.target.value); reset.setResetError(null); }} />
        {reset.resetError && <Note tone="bad">{reset.resetError}</Note>}
      </Dialog>

      {reset.resetting && phase && createPortal(
        <WaitScreen panelRef={reset.factoryResetProgressPanelRef} done={phase === "done" ? "check" : undefined} title={phase === "waiting" ? `${t("settings.resetting")}${dots}` : phase === "reconnecting" ? `${t("settings.reconnecting")}${dots}` : t("settings.backOnline")} steps={steps} />, document.body)}
      {power.phase && createPortal(
        power.phase === "off"
          ? <WaitScreen panelRef={awayRef} done="power" title={t("tray.shutdownComplete")}>{t("tray.restartInstructions")}</WaitScreen>
          : power.phase === "back"
            ? <WaitScreen panelRef={awayRef} done="check" title={t("tray.backOnline")}>{t("tray.restoringSession")}</WaitScreen>
            : <WaitScreen panelRef={awayRef} title={t(power.phase === "stopping" ? "tray.shuttingDown" : power.phase === "waiting" ? "tray.restarting" : "tray.reconnecting")}>{t(power.phase === "stopping" ? "tray.shutdownMessage" : power.phase === "waiting" ? "tray.restartMessage" : "tray.waitingOnline")}</WaitScreen>, document.body)}
    </>
  );
}
