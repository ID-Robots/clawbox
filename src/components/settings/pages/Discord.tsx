"use client";

import { BackgroundTaskInline } from "@/components/BackgroundTaskProgress";
import { Button, ButtonLink, Buttons, Check, Loading, Note, Pad, Row, SecretField, Section, State, Status, Steps, Verdict, type Tone } from "@/components/kit";
import type { PageProps } from "../SettingsPage";
import { ChannelTop } from "./Channels";
import ContactTools from "./ContactTools";

const PORTAL = <a className="k-link" href="https://discord.com/developers/applications" target="_blank" rel="noopener noreferrer">discord.com/developers</a>;

export default function Discord(props: PageProps) {
  const { state } = props;
  const { t, channelState, channels, jobFor } = state;
  const dc = state.discord;
  const job = jobFor("discord");
  const setUp = dc.dcConfigured === true && !dc.dcReconfigure;
  // One line per state, so the colour and the sentence cannot drift apart, and "works" is reached from exactly one of them.
  const now: { tone?: Tone; title: string; help?: string } = dc.dcState === "connected"
    ? { tone: "good", title: dc.dcBotName || t("settings.discordStateConnected"), help: t("settings.discordStateConnectedHint") }
    : dc.dcState === "intents-missing" ? { tone: "warn", title: t("settings.discordStateIntentsMissing"), help: t("settings.discordStateIntentsMissingHint") }
      : dc.dcState === "denied-no-allowlist" ? { tone: "warn", title: t("settings.discordStateDenied"), help: t("settings.discordStateDeniedHint") }
        : dc.dcState === "offline" ? { title: t("settings.discordStateOffline"), help: t("settings.discordStateOfflineHint") }
          // No state reported: the bot is set up, and nothing is claimed about whether it is live.
          : { title: dc.dcBotName || t("settings.botConnected") };
  return (
    <>
      <ChannelTop {...props} title={t("settings.discord")} about={t("set.discord.about")} />
      <BackgroundTaskInline taskId={job?.id ?? null} testId="settings-channel-job-discord" />
      {dc.dcConfigured === null && (channelState("discord") === "unreachable"
        ? <State icon="cloud_off" title={t("set.noAnswer")} action={<Button onClick={() => { channels.unsettleChannel("discord"); void dc.refreshDiscordStatus(); }}>{t("set.tryAgain")}</Button>}>{t("set.noAnswerHint")}</State>
        : <Loading label={t("set.loading")} rows={2} />)}

      {setUp && (
        <>
          <Section title={t("set.telegram.bot")}>
            <div data-testid="discord-status-card" data-state={dc.dcState ?? "unknown"}><Row wrap label={now.title} help={now.help}>{dc.dcState === "connected" ? <Status tone="good">{t("settings.discordActive")}</Status> : now.tone ? <Status tone={now.tone}>{t("set.home.needs")}</Status> : null}</Row></div>
            <Pad>
              {dc.dcTokenRejected && <Note tone="bad">{t("settings.discordTokenRejected")}</Note>}
              {dc.dcAllowAllUsers && <Note tone="warn" live={false}>{t("settings.discordAllowAllWarning")}</Note>}
              <Verdict said={dc.dcStatus} />
              <Buttons>
                {/* Opened from here (a second server, a reload since the save): the join is watched for the same way, so the new server is set up without another save. */}
                {dc.dcInviteUrl && !dc.dcNeedsInvite && <ButtonLink href={dc.dcInviteUrl} icon="open_in_new" testId="discord-invite-link" onClick={() => { dc.setDcStatus(null); dc.setDcNeedsInvite("another"); }}>{t("settings.discordInviteOpen")}</ButtonLink>}
                <Button kind="quiet" onClick={() => { dc.setDcReconfigure(true); dc.setDcStatus(null); }}>{t("settings.reconfigureBot")}</Button>
              </Buttons>
            </Pad>
          </Section>
        </>
      )}

      {/* Because the save was refused, or because the gateway reports it: the same trouble, the same four steps. */}
      {(dc.dcIntentsMissing !== null || dc.dcState === "intents-missing") && (
        <Section title={t("settings.discordIntentsFixTitle")} about={t("settings.discordStateIntentsMissingHint")} testId="discord-intents-fix">
          <Pad>
            <Steps><li>{t("settings.discordIntentsFixStep1")} {PORTAL}</li><li>{t("settings.discordIntentsFixStep2")}</li><li>{t("settings.discordIntentsFixStep3")}</li><li>{t("settings.discordIntentsFixStep4")}</li></Steps>
            {dc.dcIntentsMissing?.map((intent) => <p key={intent} className="k-mono" style={{ color: "var(--k-warn)" }}>{intent}</p>)}
          </Pad>
        </Section>
      )}

      {/* The step between a saved token and a working bot: a server. The page finishes the setup by itself once it has joined. */}
      {setUp && dc.dcNeedsInvite && (
        <Section title={t("settings.discordInviteTitle")} about={t("settings.discordInviteHint")} testId="discord-invite">
          <Pad>
            {dc.dcInviteUrl && <Buttons><ButtonLink kind="main" href={dc.dcInviteUrl} icon="open_in_new" testId="discord-invite-open">{t("settings.discordInviteOpen")}</ButtonLink></Buttons>}
            <Status tone="busy" live>{t("settings.discordInviteWaiting")}</Status>
            <p className="k-small">{t("settings.discordPermissionsNote")}</p>
          </Pad>
        </Section>
      )}

      {/* A connected bot refuses every message until somebody is on this list, and says so only in a log. */}
      {setUp && dc.dcAllowlistSupported && (
        <Section title={t("settings.discordMembersTitle")} about={t("settings.discordMembersHint")} testId="discord-members">
          {dc.dcMembersUnavailable && <Pad><Note tone="warn" live={false}>{t("settings.discordMembersUnavailable")}</Note></Pad>}
          {dc.dcMembers.map((member) => <Check key={member.id} on={dc.dcSelected.includes(member.id)} disabled={dc.dcMembersSaving || job !== null} onChange={() => dc.toggleDiscordMember(member.id)} label={member.displayName || member.username || member.id} help={member.isOwner ? t("settings.discordMembersOwner") : member.guildName} />)}
          {dc.dcMembers.length === 0 && <Row label={<span style={{ color: "var(--k-ink-3)" }}>{t("settings.discordMembersNone")}</span>} />}
          {dc.dcMembers.length > 0 && (
            <Pad>
              {/* The box refuses an empty list too; said here so nobody has to press to find out. */}
              {dc.dcSelected.length === 0 && <Note tone="warn" testId="discord-members-empty">{t("settings.discordMembersEmptyWarning")}</Note>}
              <Buttons><Button busy={dc.dcMembersSaving} disabled={job !== null || dc.dcSelected.length === 0} onClick={() => void dc.saveDiscordMembers()}>{t("settings.discordMembersSave")}</Button></Buttons>
            </Pad>
          )}
        </Section>
      )}

      {setUp && <ContactTools t={t} channel="discord" people={`${dc.dcMembersSaving}:${dc.dcMembers.length}`} names={Object.fromEntries(dc.dcMembers.map((member) => [member.id, member.displayName || member.username || ""]))} />}

      {(dc.dcConfigured === false || dc.dcReconfigure) && (
        <Section title={t(dc.dcReconfigure ? "settings.reconfigureBot" : "settings.discordGuideTitle")}>
          <Pad>
            {/* Public Bot is on by default at Discord. Left on, anyone with the client id can add the bot to their own server, and a server's owner is given access on join. */}
            <Steps><li>{t("settings.discordStep1")} {PORTAL}</li><li>{t("settings.discordStep2")}</li><li>{t("settings.discordStep3")}</li><li>{t("settings.discordStepPublicBot")}</li><li>{t("settings.discordStep4")}</li></Steps>
            <Note tone="warn" live={false}>{t("settings.discordIntentsWarning")}</Note>
            <SecretField id="settings-dc-token" label={t("settings.botToken")} show={t("set.show")} hide={t("set.hide")} placeholder="••••••••••••••••••••••••" value={dc.dcToken}
              onChange={(e) => { dc.setDcToken(e.target.value); dc.setDcStatus(null); }} onKeyDown={(e) => { if (e.key === "Enter") void dc.saveDiscord(); }} />
            <Verdict said={dc.dcStatus} />
            <Buttons>
              <Button kind="main" busy={dc.dcSaving} disabled={job !== null || !dc.dcToken.trim()} onClick={() => void dc.saveDiscord()}>{dc.dcSaving ? t("settings.discordChecking") : t("settings.connect")}</Button>
              {dc.dcReconfigure && <Button kind="quiet" onClick={() => { dc.setDcReconfigure(false); dc.setDcStatus(null); dc.setDcToken(""); }}>{t("cancel")}</Button>}
            </Buttons>
          </Pad>
        </Section>
      )}
    </>
  );
}
