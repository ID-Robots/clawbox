"use client";

import { useState } from "react";
import { QRCodeSVG } from "qrcode.react";
import { BackgroundTaskInline } from "@/components/BackgroundTaskProgress";
import { Button, Buttons, Choices, Dialog, Field, Fold, Loading, Note, Pad, Row, Section, State, Status, Steps, Switch, Verdict } from "@/components/kit";
import type { PageProps } from "../SettingsPage";
import { ChannelTop } from "./Channels";
import ContactTools from "./ContactTools";

export default function Whatsapp(props: PageProps) {
  const { state } = props;
  const { t, channelState, channels, jobFor } = state;
  const { whatsappPaneRef } = channels;
  const wa = state.whatsapp;
  const { waStatus, waPair } = wa;
  const job = jobFor("whatsapp");
  const busy = wa.waPairBusy || job !== null;
  const held = wa.waSaving || job !== null;
  const paired = waStatus?.paired === true || waPair?.phase === "paired";
  const phase = waPair?.phase ?? "idle";
  const [advanced, setAdvanced] = useState(false);
  return (
    /* `tabIndex={-1}` is not a tab stop; it is somewhere for focus to land when "Try again" replaces itself. */
    <div className="set-stack" data-testid="settings-section-whatsapp" ref={whatsappPaneRef} tabIndex={-1} style={{ outline: "none" }}>
      <ChannelTop {...props} title={t("settings.whatsapp")} about={t("set.whatsapp.about")} />
      <BackgroundTaskInline taskId={job?.id ?? null} testId="settings-channel-job-whatsapp" />

      {/* Upstream's ban risk, before anything else: the one thing to know before linking a number. */}
      <Note tone="warn" live={false} title={t("settings.whatsappRiskTitle")}>{t("settings.whatsappRiskBody")}</Note>

      {waStatus && !waStatus.supported && <State icon="block" title={t("settings.whatsappUnsupportedTitle")}>{t("settings.whatsappUnsupportedBody")}</State>}
      {waStatus === null && (channelState("whatsapp") === "unreachable" ? (
        <State icon="cloud_off" title={t("set.noAnswer")} testId="whatsapp-status-unavailable" action={(
          <Button testId="whatsapp-status-retry" onClick={() => {
            // This card is about to be replaced: focus goes to the page before it does.
            whatsappPaneRef.current?.focus();
            channels.unsettleChannel("whatsapp");
            void wa.refreshWhatsapp();
          }}>{t("settings.retry")}</Button>
        )}>{t("settings.statusUnavailable")}</State>
      ) : <Loading label={t("set.loading")} />)}

      {/* Everything here changes the channel, so it is offered only over one that was really read. */}
      {waStatus?.supported && (
        <>
          <Section title={t("settings.whatsappPairTitle")} testId="whatsapp-pairing">
            <Row wrap label={paired ? t("settings.whatsappPairedTitle") : t(waStatus.state === "not_configured" ? "settings.whatsappNotConfiguredHint" : "settings.whatsappGatewayStopped")}
              help={paired ? (wa.waPairedNumber ? t("settings.whatsappPairedAs", { number: wa.waPairedNumber }) : t(waStatus.receiving ? "settings.whatsappActiveHint" : "settings.whatsappGatewayStopped")) : undefined}>
              <Status tone={waStatus.receiving ? "good" : waStatus.state === "not_configured" ? undefined : "warn"}>{t(waStatus.receiving ? "settings.whatsappActive" : waStatus.state === "paired" ? "settings.whatsappPairedIdle" : waStatus.state === "enabled_not_paired" ? "settings.whatsappEnabledNotPaired" : "settings.notConfigured")}</Status>
            </Row>
            {waStatus.bridgeReady === false && <Pad><Note tone="warn" live={false}>{t("settings.whatsappBridgeMissing")}</Note></Pad>}
            <Pad>
              {paired ? (
                <>
                  <p className="k-small">{t("settings.whatsappUnpairHint")}</p>
                  <Buttons>
                    <Button disabled={busy} onClick={() => void wa.startWhatsappPairing(true)}>{t("settings.whatsappPairRelink")}</Button>
                    <Button kind="quiet" tone="bad" disabled={busy} onClick={() => wa.setWaUnpairConfirm(true)}>{t("settings.whatsappUnpair")}</Button>
                  </Buttons>
                </>
              ) : (
                <>
                  {(phase === "idle" || phase === "error") && (
                    <>
                      <p>{t("settings.whatsappPairIntro")}</p>
                      {phase === "error" && (
                        // Two harnesses, two words for one thing: Hermes cannot find its script, OpenClaw has no provider and could not install one.
                        <Note tone="bad" title={t("settings.whatsappPairFailedTitle")}>{waPair?.error === "bridge_missing" || waPair?.error === "plugin_missing" ? t("settings.whatsappPairErrBridge") : waPair?.error === "install_failed" ? t("settings.whatsappPairErrInstall") : t("settings.whatsappPairErrGeneric")}</Note>
                      )}
                      <Buttons><Button kind="main" icon="qr_code_2" disabled={busy} testId="whatsapp-pair-start" onClick={() => void wa.startWhatsappPairing(false)}>{t(phase === "error" ? "settings.whatsappPairRetry" : "settings.whatsappPairButton")}</Button></Buttons>
                    </>
                  )}
                  {(phase === "preparing" || phase === "starting") && (
                    <div aria-live="polite"><Status tone="busy">{t(phase === "preparing" ? "settings.whatsappPairPreparing" : "settings.whatsappPairStarting")}</Status><p className="k-small">{t(phase === "preparing" ? "settings.whatsappPairPreparingHint" : "settings.whatsappPairStartingHint")}</p></div>
                  )}
                  {/* A white plate and a wide quiet zone, or a phone's camera has to fight the dark page; level L keeps the squares big: these codes run past 200 characters. */}
                  {phase === "waiting" && (waPair?.qr || waPair?.qrImage) && (
                    <div aria-live="polite" className="set-scan">
                      <span className="set-qr" data-testid="whatsapp-qr">
                        {/* Hermes hands over the raw code, drawn here; OpenClaw's plugin a finished picture. */}
                        {waPair.qr
                          ? <QRCodeSVG value={waPair.qr} size={256} level="L" marginSize={4} bgColor="#ffffff" fgColor="#000000" title={t("settings.whatsappPairQrLabel")} />
                          // eslint-disable-next-line @next/next/no-img-element
                          : <img src={waPair.qrImage as string} alt={t("settings.whatsappPairQrLabel")} width={256} height={256} />}
                      </span>
                      <div>
                        <p className="k-say">{t("settings.whatsappPairScanTitle")}</p>
                        <p style={{ marginTop: 8 }}>{t("settings.whatsappPairScanHint")}</p>
                        <p className="k-small" style={{ marginTop: 8 }}>{t("settings.whatsappPairNoRush")}</p>
                        <div style={{ marginTop: 14 }}><Button disabled={busy} onClick={() => void wa.cancelWhatsappPairing()}>{t("settings.whatsappPairCancel")}</Button></div>
                      </div>
                    </div>
                  )}
                  {phase === "scanned" && <div aria-live="polite"><Status tone="busy">{t("settings.whatsappPairScanned")}</Status><p className="k-small">{t("settings.whatsappPairScannedHint")}</p></div>}
                </>
              )}
            </Pad>
          </Section>

          <Section title={t("settings.whatsappAllowedTitle")} about={t("settings.whatsappAllowedHint")}>
            {waStatus.allowAllUsers && <Pad><Note tone="warn" live={false}>{t("settings.whatsappAllowAllWarning")}</Note></Pad>}
            {(waStatus.allowedUsers ?? []).map((number) => <Row key={number} icon="person" label={<span className="k-mono">+{number}</span>}><Button kind="quiet" tone="bad" small disabled={held} onClick={() => void wa.removeWhatsappNumber(number)}>{t("settings.whatsappRemoveNumber")}</Button></Row>)}
            {(waStatus.allowedUsers ?? []).length === 0 && <Row label={<span style={{ color: "var(--k-ink-3)" }}>{t("settings.whatsappNoNumbers")}</span>} />}
            <Pad>
              <div className="k-join">
                <Field quiet label={t("settings.whatsappNumberPlaceholder")} placeholder={t("settings.whatsappNumberPlaceholder")} type="tel" inputMode="tel" value={wa.waNumber} onChange={(e) => wa.setWaNumber(e.target.value)} />
                <Button disabled={held || !wa.waNumber.trim()} onClick={() => void wa.addWhatsappNumber()}>{t("settings.whatsappAddNumber")}</Button>
              </div>
            </Pad>
          </Section>

          <ContactTools t={t} channel="whatsapp" people={(waStatus.allowedUsers ?? []).join()} />

          <Section title={t("settings.whatsappModeTitle")}>
            <Choices label={t("settings.whatsappModeTitle")} name="settings-whatsapp-mode" value={waStatus.mode} disabled={held} onPick={(mode) => void wa.saveWhatsapp({ mode })}
              options={[{ id: "bot", label: t("settings.whatsappModeBot"), help: t("settings.whatsappModeBotHint") }, { id: "self-chat", label: t("settings.whatsappModeSelf"), help: t("settings.whatsappModeSelfHint") }]} />
            {/* Not possible before a phone is linked. */}
            <Row label={t("settings.whatsappEnable")} help={t(waStatus.paired ? "settings.whatsappEnableHint" : "settings.whatsappEnableBlocked")}>
              <Switch on={!!waStatus.enabled} label={t("settings.whatsappEnable")} disabled={held || (!waStatus.paired && !waStatus.enabled)} onChange={(enabled) => void wa.saveWhatsapp({ enabled })} />
            </Row>
          </Section>
          <Verdict said={wa.waMsg} />

          {/* The old way through a terminal: it still works, and is what is left when the bridge cannot start. */}
          <Fold icon="terminal" title={t("settings.whatsappAdvancedToggle")} open={advanced} onToggle={setAdvanced}>
            <Pad><Steps><li>{t("settings.whatsappPairStep1")}</li><li>{t("settings.whatsappPairStep2")} <b className="k-mono">hermes whatsapp</b></li><li>{t("settings.whatsappPairStep3")}</li></Steps></Pad>
          </Fold>
        </>
      )}
      <Dialog open={wa.waUnpairConfirm} onClose={() => wa.setWaUnpairConfirm(false)} title={t("settings.whatsappUnpair")} actions={<><Button disabled={busy} onClick={() => wa.setWaUnpairConfirm(false)}>{t("settings.whatsappUnpairCancel")}</Button><Button kind="danger" busy={wa.waPairBusy} disabled={busy} onClick={() => void wa.unpairWhatsappPhone()}>{t("settings.whatsappUnpairConfirm")}</Button></>}>
        <p>{t("settings.whatsappUnpairHint")}</p>
        <Verdict said={wa.waMsg?.type === "error" ? wa.waMsg : null} />
      </Dialog>
    </div>
  );
}
