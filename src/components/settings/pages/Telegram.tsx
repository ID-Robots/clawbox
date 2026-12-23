"use client";

import { QRCodeSVG } from "qrcode.react";
import { BackgroundTaskInline } from "@/components/BackgroundTaskProgress";
import TelegramConfiguringOverlay from "@/components/TelegramConfiguringOverlay";
import { Button, ButtonLink, Buttons, Field, Loading, Note, Pad, Row, SecretField, Section, State, Status, Steps, Switch, Tag, Verdict } from "@/components/kit";
import type { PageProps } from "../SettingsPage";
import { between } from "../words";
import { ChannelTop } from "./Channels";

export default function Telegram(props: PageProps) {
  const { state, links } = props;
  const { t, channelState, channels, jobFor } = state;
  const tg = state.telegram;
  const job = jobFor("telegram");
  const setUp = tg.tgConfigured === true && !tg.tgReconfigure && !tg.tgConfiguring;
  const silent = tg.tgReceiving === false;
  return (
    <>
      <ChannelTop {...props} title={t("settings.telegram")} about={t("set.telegram.about")} />
      <div className="k-host"><BackgroundTaskInline taskId={job?.id ?? null} testId="settings-channel-job-telegram" /></div>

      {tg.tgConfigured === null && !tg.tgConfiguring && (channelState("telegram") === "unreachable"
        ? <State icon="cloud_off" title={t("set.noAnswer")} action={<Button onClick={() => { channels.unsettleChannel("telegram"); void tg.refreshTelegramStatus(); }}>{t("set.tryAgain")}</Button>}>{t("set.noAnswerHint")}</State>
        : <Loading label={t("set.loading")} rows={2} />)}

      {setUp && (
        <>
          {silent && <Note tone="warn" live={false} title={t("settings.channelNotReceiving")}>{t("set.home.need.silentHelp")}</Note>}
          <Section title={t("set.telegram.bot")}>
            <Row label={tg.tgBotInfo?.firstName || t(silent ? "settings.telegram" : "settings.botConnected")} help={tg.tgBotInfo?.username ? `@${tg.tgBotInfo.username}` : undefined} wrap>
              {/* `null` (this box cannot say) keeps "works": only the gateway's own no takes it away. */}
              <Status tone={silent ? "warn" : "good"}>{silent ? t("settings.channelNotReceiving") : t("set.telegram.works")}</Status>
            </Row>
            {/* Progress streaming is the OpenClaw gateway's Telegram setting; Hermes has no such mode, so only this row goes there. */}
            {links.edition !== "hermes" && (
              <div>
                <Row label={t("settings.telegramProgress")} help={t("settings.telegramProgressHint")}>
                  <Switch on={!!tg.tgStreaming} label={t("settings.telegramProgress")} busy={tg.tgStreamingPending} disabled={job !== null || tg.tgStreaming === null} onChange={(on) => void tg.toggleTelegramStreaming(on)} />
                </Row>
                {/* There from the start, so what is said is a change of text and is read out; polite: the save landed, only the switch-over waits. */}
                <p role="status" aria-live="polite" data-testid="telegram-streaming-notice" className={tg.tgStreamingNotice ? "k-small" : "k-sr"} style={tg.tgStreamingNotice ? { padding: "0 18px 12px", color: "var(--k-warn)" } : undefined}>{tg.tgStreamingNotice ?? ""}</p>
              </div>
            )}
            <Pad>
              <Buttons>
                {tg.tgBotInfo?.link && <ButtonLink kind="main" icon="open_in_new" href={tg.tgBotInfo.link}>{t("settings.openInTelegram", { name: `@${tg.tgBotInfo.username}` })}</ButtonLink>}
                <Button kind="quiet" onClick={() => { tg.setTgReconfigure(true); tg.setTgStatus(null); }}>{t("settings.reconfigureBot")}</Button>
              </Buttons>
            </Pad>
          </Section>

          <Section title={t("set.telegram.people")} about={t("set.telegram.peopleAbout")}>
            {tg.tgApproved.map((one) => <Row key={one.id} icon="person" label={one.name || one.id} help={one.name ? one.id : undefined}><Tag tone="good">{t("set.telegram.works")}</Tag></Row>)}
            {tg.tgApproved.length === 0 && <Row label={<span style={{ color: "var(--k-ink-3)" }}>{t("settings.pairingNoApproved")}</span>} />}
            {tg.tgPending?.map((one, i) => (
              <Row key={one.code || one.id || i} icon="person_add" label={one.name || one.id || one.code || `#${i + 1}`} help={t("settings.pairingPending")}>
                {one.code && <Button small disabled={tg.tgApproving} onClick={() => void tg.approvePairingCode(one.code!)}>{t("settings.pairingApprove")}</Button>}
              </Row>
            ))}
            <Pad>
              <div className="k-join">
                <Field quiet label={t("settings.pairingCodePlaceholder")} placeholder={t("settings.pairingCodePlaceholder")} value={tg.tgPairingCode} maxLength={8} spellCheck={false} autoCapitalize="characters" autoComplete="off" className="k-mono"
                  onChange={(e) => { tg.setTgPairingCode(e.target.value.toUpperCase()); tg.setTgPairingStatus(null); }} onKeyDown={(e) => { if (e.key === "Enter" && !tg.tgApproving) void tg.approvePairingCode(tg.tgPairingCode); }} />
                <Button busy={tg.tgApproving} disabled={tg.tgPairingCode.trim().length !== 8} onClick={() => void tg.approvePairingCode(tg.tgPairingCode)}>{t("settings.pairingApprove")}</Button>
              </div>
              {/* Asked for by hand: the list costs the box a slow command. */}
              <Buttons>
                <Button kind="quiet" small icon="refresh" busy={tg.tgPendingLoading} onClick={() => void tg.loadPending()}>{tg.tgPendingLoading ? t("settings.pairingChecking") : t("settings.pairingCheck")}</Button>
                {tg.tgPending?.length === 0 && <span className="k-small" role="status">{t("settings.pairingNoPending")}</span>}
              </Buttons>
              <Verdict said={tg.tgPairingStatus} />
            </Pad>
          </Section>
        </>
      )}

      {/* Shown when there is no bot yet, or for another one. */}
      {(tg.tgConfigured === false || tg.tgReconfigure || tg.tgConfiguring) && (
        <Section title={tg.tgReconfigure ? t("settings.reconfigureBot") : t("set.telegram.makeTitle")}>
          <Pad>
            {tg.tgConfiguring && (
              <div className="k-host" style={{ position: "relative", minHeight: 240 }}>
                <TelegramConfiguringOverlay
                  waitFor={tg.tgConfigurePromise}
                  onDone={() => { tg.setTgConfiguring(false); tg.setTgConfigurePromise(undefined); void tg.refreshTelegramStatus(); }}
                  onTimeout={() => {
                    tg.tgSaveControllerRef.current?.abort();
                    tg.tgSaveControllerRef.current = null;
                    tg.setTgSaving(false);
                    tg.setTgConfiguring(false);
                    tg.setTgConfigurePromise(undefined);
                    tg.setTgStatus({ type: "error", message: t("settings.connectionFailed") });
                    void tg.refreshTelegramStatus();
                  }}
                />
              </div>
            )}
            <div className="set-guide" hidden={tg.tgConfiguring}>
              <Steps>
                <li>{between(t("set.telegram.step1"), "{link}", <a className="k-link" href="https://t.me/BotFather" target="_blank" rel="noopener noreferrer">@BotFather</a>)}</li>
                <li>{between(t("set.telegram.step2"), "{cmd}", <b className="k-mono">/newbot</b>)}</li>
                <li>{t("set.telegram.step3")}</li>
              </Steps>
              <span className="set-qr"><QRCodeSVG value="https://t.me/BotFather" size={104} level="M" bgColor="#ffffff" fgColor="#0b1230" title="BotFather" /></span>
            </div>
            <div hidden={tg.tgConfiguring}>
              <SecretField id="settings-tg-token" label={t("settings.botToken")} show={t("set.show")} hide={t("set.hide")} placeholder="123456789:ABCdefGHIjklMNOpqrsTUVwxyz" value={tg.tgToken}
                onChange={(e) => { tg.setTgToken(e.target.value); tg.setTgStatus(null); }} onKeyDown={(e) => { if (e.key === "Enter") void tg.saveTelegram(); }} />
            </div>
            <Verdict said={tg.tgStatus} />
            <div hidden={tg.tgConfiguring}>
              <Buttons>
                <Button kind="main" busy={tg.tgSaving} disabled={job !== null || !tg.tgToken.trim()} onClick={() => void tg.saveTelegram()}>{tg.tgSaving ? t("connecting") : t("settings.connect")}</Button>
                {tg.tgReconfigure && <Button kind="quiet" onClick={() => { tg.setTgReconfigure(false); tg.setTgStatus(null); tg.setTgToken(""); }}>{t("cancel")}</Button>}
              </Buttons>
            </div>
          </Pad>
        </Section>
      )}
    </>
  );
}
