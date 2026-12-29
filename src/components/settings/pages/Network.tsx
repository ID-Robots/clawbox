"use client";

import { useState } from "react";
import { createPortal } from "react-dom";
import SignalBars from "@/components/SignalBars";
import WifiConnectedDialog from "@/components/WifiConnectedDialog";
import { Button, Buttons, CopyButton, Dialog, Field, Fold, Icon, Note, Pad, PageHeader, Row, SecretField, Section, Status, Switch, Verdict } from "@/components/kit";
import { dbmToLevel, signalToLevel } from "@/lib/wifi-utils";
import type { PageProps } from "../SettingsPage";
import WaitScreen from "../WaitScreen";

/** The network the box is on, the ones it knows, its address, and its own Wi-Fi. */
export default function Network({ titleId, state }: PageProps) {
  const { t, tr, network: net } = state;
  const [forgetting, setForgetting] = useState<string | null>(null);
  const { connectedSSID, ethernet, wifiQuality, hotspotEnabled, hotspotActive } = net;
  const level = wifiQuality.signalDbm === null ? null : dbmToLevel(wifiQuality.signalDbm);
  const strength = level === null ? null : t(level >= 4 ? "set.wifi.signal.good" : level >= 2 ? "set.wifi.signal.fair" : "set.wifi.signal.weak");
  const figures = [wifiQuality.signalDbm !== null && `${wifiQuality.signalDbm} dBm`, wifiQuality.bitrateMbps !== null && `${Math.round(wifiQuality.bitrateMbps)} Mbps`, wifiQuality.pingMs !== null && `${wifiQuality.pingMs} ms`].filter(Boolean).join(" · ");
  const form = net.ssid !== "" || net.showManualWifi;
  const cleanName = net.hostnameInput.trim().toLowerCase().replace(/\.local$/, "");
  const online = !!connectedSSID || ethernet.connected;
  return (
    <>
      <PageHeader id={titleId} title={t("set.wifi")} about={t("set.wifi.about")} />

      <Section>
        <Row icon={connectedSSID ? "wifi" : ethernet.connected ? "settings_ethernet" : "wifi_off"} wrap
          label={connectedSSID ?? (ethernet.connected ? `${t("wifi.ethernet")}${ethernet.iface ? ` (${ethernet.iface})` : ""}` : t(net.networkKnown ? "settings.noWifiConnection" : "set.home.checking"))}
          help={connectedSSID ? [strength, figures].filter(Boolean).join(" · ") : ethernet.connected ? tr("settings.wired", "Wired") : net.networkKnown ? t("settings.connectToNetwork") : undefined}>
          {(online || net.networkKnown) && <Status tone={online ? "good" : "bad"}>{t(online ? "settings.connected" : "set.home.offlineShort")}</Status>}
        </Row>
      </Section>

      <Section id="set-wifi-join" title={t("set.wifi.join")} about={t("set.wifi.joinAbout")}
        action={net.wifiNetworks !== null && !form ? <Button kind="quiet" small icon="refresh" busy={net.wifiScanning} onClick={() => void net.scanWifiNetworks()}>{net.wifiScanning ? t("settings.scanning") : t("wifi.refresh")}</Button> : undefined}>
        {net.wifiNetworks === null && !form && <Pad><Buttons><Button kind={online ? "key" : "main"} icon="wifi_find" busy={net.wifiScanning} onClick={() => void net.scanWifiNetworks()}>{net.wifiScanning ? t("settings.scanning") : t("settings.availableNetworks")}</Button></Buttons></Pad>}
        {net.wifiNetworks !== null && !form && (
          <>
            {net.wifiNetworks.map((one) => (
              <button key={one.ssid} type="button" className="k-row" data-press="" onClick={() => net.selectNetwork(one)}>
                <span aria-hidden="true"><SignalBars level={signalToLevel(one.signal)} /></span>
                <span className="k-row-text"><span className="k-row-label">{one.ssid}</span></span>
                {one.security && one.security !== "--" && <Icon name="lock" />}
                <span className="k-i material-symbols-rounded k-go" aria-hidden="true">chevron_right</span>
              </button>
            ))}
            {net.wifiNetworks.length === 0 && <Row label={t("settings.noNetworks")} />}
            <Row icon="add" label={t("settings.otherNetwork")} onPress={() => net.setShowManualWifi(true)} />
          </>
        )}
        {form && (
          <Pad>
            <Field label={t("settings.networkName")} placeholder={t("settings.enterNetworkName")} value={net.ssid} readOnly={!net.showManualWifi && net.wifiNetworks !== null} onChange={(e) => net.setSsid(e.target.value)} />
            <SecretField label={t("settings.password")} show={t("login.showPassword")} hide={t("login.hidePassword")} placeholder={t("settings.enterPassword")} autoFocus value={net.wifiPass} onChange={(e) => net.setWifiPass(e.target.value)} onKeyDown={(e) => { if (e.key === "Enter") void net.connectWifi(); }} />
            <p className="k-small">{t("settings.wifiWarning")}</p>
            <Buttons>
              <Button kind="main" busy={net.wifiConnecting} disabled={!net.ssid.trim()} onClick={() => void net.connectWifi()}>{net.wifiConnecting ? t("connecting") : t("settings.connect")}</Button>
              <Button kind="quiet" onClick={() => { net.setSsid(""); net.setWifiPass(""); net.setWifiStatus(null); net.setShowManualWifi(false); }}>{t("settings.back")}</Button>
            </Buttons>
            <Verdict said={net.wifiStatus} />
          </Pad>
        )}
      </Section>
      {/* Outside the form: a join clears it, and with it whatever it holds. */}
      {net.wifiJoined && <WifiConnectedDialog ssid={net.wifiJoined.ssid} ip={net.wifiJoined.ip} onClose={() => net.setWifiJoined(null)} />}

      {net.savedNetworks.length > 0 && (
        <Section title={t("set.wifi.saved")} about={t("set.wifi.savedAbout")}>
          {net.savedNetworks.map((one) => {
            const editing = net.savedEditing === one.name;
            return (
              <div key={one.name}>
                <Row icon={one.device ? "wifi" : "wifi_password"} label={one.name} help={one.device ? t("settings.connected") : undefined}>
                  <Button kind="quiet" small only icon={editing ? "close" : "edit"} disabled={net.savedBusy === one.name} title={t("settings.editPassword")} aria-label={t("settings.editPasswordFor", { name: one.name })} onClick={() => { net.setSavedEditing(editing ? null : one.name); net.setSavedNewPassword(""); net.setSavedStatus(null); }} />
                  <Button kind="quiet" small only tone="bad" icon="delete" disabled={net.savedBusy === one.name} title={t("settings.forgetNetwork")} aria-label={t("settings.forgetNetworkFor", { name: one.name })} onClick={() => { if (!state.gate("network")) setForgetting(one.name); }} />
                </Row>
                {editing && (
                  <div style={{ padding: "0 18px 14px" }} className="k-join">
                    <SecretField quiet label={t("settings.security.newPassword")} show={t("login.showPassword")} hide={t("login.hidePassword")} placeholder={t("settings.security.newPassword")} maxLength={63} value={net.savedNewPassword} onChange={(e) => { net.setSavedNewPassword(e.target.value); net.setSavedStatus(null); }} />
                    <Button busy={net.savedBusy === one.name} disabled={net.savedNewPassword.length < 8} onClick={() => void net.updateSavedPassword(one.name)}>{t("save")}</Button>
                  </div>
                )}
              </div>
            );
          })}
          {net.savedStatus && <Pad><Verdict said={net.savedStatus} /></Pad>}
        </Section>
      )}

      <Section id="set-address" title={t("set.wifi.address")} about={t("set.wifi.addressAbout")}>
        {net.localUrl && <Row label={<a className="k-link k-mono" style={{ fontSize: 16 }} href={net.fullLocalUrl}>{net.localUrl}</a>}><CopyButton text={net.fullLocalUrl} label={t("copy")} done={t("copied")} said={tr("settings.urlCopiedToClipboard", "URL copied to clipboard")} /></Row>}
        {net.ipv4 && <Row label={t("set.wifi.addressIp")} help={tr("settings.mdnsHint", "{url} also works on networks that support mDNS. The IP can change when the device reconnects — reserve it in your router for a permanent address.").replaceAll("{url}", net.localUrl)} value={<a className="k-link k-mono" href={net.ipUrl}>{net.ipv4}</a>}><CopyButton text={net.ipUrl} label={t("copy")} done={t("copied")} said={tr("settings.urlCopiedToClipboard", "URL copied to clipboard")} /></Row>}
      </Section>
      <Fold icon="edit" title={t("set.wifi.rename")} about={t("set.wifi.renameAbout")} buttonTestId="settings-rename">
        <Pad>
          <div className="k-join">
            <Field label={t("settings.localUrl")} help={t("settings.localUrlDesc")} tail=".local" placeholder="clawbox" maxLength={63} spellCheck={false} autoCapitalize="none" value={net.hostnameInput} onChange={(e) => { net.setHostnameInput(e.target.value); net.setHostnameStatus(null); }} />
          </div>
          <Buttons><Button disabled={net.hostnameSaving || !cleanName || cleanName === net.hostname} onClick={() => net.setHostnameConfirm(true)}>{t("settings.save")}</Button></Buttons>
          <Verdict said={net.hostnameStatus} />
        </Pad>
      </Fold>

      <Section id="set-hotspot" title={t("set.wifi.own")} about={t("set.wifi.ownAbout")}>
        <Row label={net.hotspotSSID} help={hotspotEnabled ? t("settings.hotspotDesc", { ssid: net.hotspotSSID }) : undefined}>
          <Switch on={hotspotEnabled === true} label={t("settings.hotspot")} busy={net.hotspotToggling} disabled={hotspotEnabled === null} onChange={net.toggleHotspot} />
        </Row>
        {net.hotspotApWarning && <Pad><Note tone="warn">{net.hotspotApWarning}</Note></Pad>}
        {/* Off, but the setup network is still up — a stop that failed, or something else that raised it: said, with the stop again, not a quiet "off" (#1517). */}
        {hotspotEnabled === false && hotspotActive === true && (
          <Pad><Note tone="warn" testId="hotspot-off-but-broadcasting" action={<Button small disabled={net.hotspotToggling} onClick={() => void net.performHotspotToggle(false)}>{tr("settings.hotspotStopNow", "Stop it now")}</Button>}>{tr("settings.hotspotOffButBroadcasting", "The hotspot is switched off, but this ClawBox is still broadcasting it.")}</Note></Pad>
        )}
        {hotspotEnabled && hotspotActive === false && (
          <Pad>
            <Note tone="warn" live={false}>
              <p>{net.hotspotBlockedBy ? tr("settings.hotspotNotBroadcastingWifi", "Hotspot is not broadcasting because this device is connected to “{ssid}” over WiFi.").replaceAll("{ssid}", net.hotspotBlockedBy) : tr("settings.hotspotNotBroadcasting", "Hotspot is not broadcasting.")}</p>
              <p className="k-small">{tr("settings.hotspotSingleRadioNote", "The Jetson has a single WiFi radio, so the hotspot can only run when WiFi is disconnected or the device is on Ethernet. Saved settings will apply automatically the next time the AP starts.")}</p>
            </Note>
          </Pad>
        )}
        {hotspotEnabled && (
          <Pad>
            <div className="k-join">
              <Field label={t("set.wifi.ownName")} maxLength={32} placeholder="ClawBox-Setup" value={net.hotspotSSIDInput} onChange={(e) => { net.setHotspotSSIDInput(e.target.value); net.setHotspotSSIDStatus(null); }} />
              <Button busy={net.hotspotSSIDSaving} disabled={!net.hotspotSSIDInput.trim() || net.hotspotSSIDInput.trim() === net.hotspotSSID} onClick={() => void net.saveHotspotSSID()}>{t("settings.save")}</Button>
            </div>
            <Verdict said={net.hotspotSSIDStatus} />
            <div className="k-join">
              <SecretField label={t("set.wifi.ownPassword")} show={t("login.showPassword")} hide={t("login.hidePassword")} maxLength={63} placeholder={net.hotspotHasPassword ? "••••••••" : tr("settings.minEightChars", "At least 8 characters")} value={net.hotspotPassword} onChange={(e) => { net.setHotspotPassword(e.target.value); net.setHotspotPasswordStatus(null); }} />
              <Button busy={net.hotspotPasswordSaving} disabled={net.hotspotPassword.length < 8} onClick={() => void net.saveHotspotPassword()}>{t("settings.save")}</Button>
            </div>
            <Verdict said={net.hotspotPasswordStatus} />
          </Pad>
        )}
      </Section>

      <Dialog open={forgetting !== null} onClose={() => setForgetting(null)} title={t("set.wifi.forgetTitle", { name: forgetting ?? "" })}
        actions={<><Button onClick={() => setForgetting(null)}>{t("cancel")}</Button><Button kind="danger" onClick={() => { const name = forgetting; setForgetting(null); if (name) void net.forgetSavedNetwork(name); }}>{t("set.wifi.forget")}</Button></>}>
        <p>{t("set.wifi.forgetBody")}</p>
      </Dialog>
      {/* One radio: the box's own Wi-Fi takes it away from yours. */}
      <Dialog open={net.hotspotConfirmEnable} onClose={() => net.setHotspotConfirmEnable(false)} title={tr("settings.hotspotConfirmTitle", "Enable hotspot?")}
        actions={<><Button onClick={() => net.setHotspotConfirmEnable(false)}>{t("cancel")}</Button><Button kind="main" onClick={() => { net.setHotspotConfirmEnable(false); void net.performHotspotToggle(true); }}>{tr("credentials.enableHotspot", "Enable hotspot")}</Button></>}>
        <p>{tr("settings.hotspotConfirmPrefix", "The Jetson has a single WiFi radio. Turning the hotspot on will disconnect this device from")} <strong>{connectedSSID}</strong>{tr("settings.hotspotConfirmSuffix", ". You’ll lose internet until you turn the hotspot back off, plug in Ethernet, or reconfigure WiFi.")}</p>
      </Dialog>
      <Dialog open={net.hostnameConfirm} onClose={() => net.setHostnameConfirm(false)} locked={net.hostnameSaving} title={t("settings.hostnameConfirmTitle")}
        actions={<><Button disabled={net.hostnameSaving} onClick={() => net.setHostnameConfirm(false)}>{t("cancel")}</Button><Button kind="main" busy={net.hostnameSaving} onClick={() => void net.saveHostname()}>{net.hostnameSaving ? t("settings.restartingDevice") : t("settings.saveAndRestart")}</Button></>}>
        <p>{t("settings.hostnameConfirmDesc", { fqdn: `${cleanName}.local` })}</p>
        <Note tone="warn" live={false}><p>{tr("settings.hostnameReconnectAt", "After reboot you’ll need to reconnect at:")}</p><p className="k-mono">http://{cleanName}.local/</p></Note>
      </Dialog>
      {net.hostnameRebootTo && typeof document !== "undefined" && createPortal(
        <WaitScreen title={t("tray.restarting")} link={net.hostnameRebootTo}>
          {tr("settings.hostnameRebootBody", "The Jetson is rebooting with its new name.")} {tr("settings.hostnameRebootRedirect", "You’ll be redirected automatically when it’s back online.")} {tr("settings.hostnameRebootWait", "This usually takes 30–60 seconds. If your browser doesn’t redirect, click the link above.")}
        </WaitScreen>, document.body)}
    </>
  );
}
