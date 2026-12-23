"use client";

import GoogleConnectPanel from "@/components/GoogleConnectPanel";
import PluginRepairNotice from "@/components/PluginRepairNotice";
import { Button, PageHeader, Row, Section, Status, type Tone } from "@/components/kit";
import { canonicalPluginId } from "@/lib/plugin-repair-id";
import type { PageProps } from "../SettingsPage";
import { CHANNEL_IDS, PAGE_ICON, PAGE_NAME } from "../map";
import type { ChannelState } from "../state";

const HINT = { telegram: "settings.channelsTelegramHint", email: "settings.channelsEmailHint", whatsapp: "settings.channelsWhatsappHint", discord: "settings.channelsDiscordHint" } as const;
const TONE: Record<ChannelState, Tone | undefined> = { connected: "good", silent: "warn", "not-configured": undefined, unknown: "busy", unreachable: "warn" };

/** Every way to reach the assistant from outside, each with how it is right now. */
export default function Channels({ titleId, state, go }: PageProps) {
  const { t, channels, channelState, channelWord, jobFor } = state;
  const { pluginRepairs, setPluginRepairs, fetchPluginRepairs, unsettleChannel, channelRowRefs } = channels;
  const refresh = { telegram: state.telegram.refreshTelegramStatus, email: state.email.refreshEmailStatus, whatsapp: state.whatsapp.refreshWhatsapp, discord: state.discord.refreshDiscordStatus };
  return (
    <>
      <PageHeader id={titleId} title={t("set.channels")} about={t("set.channels.about")} />
      <Section title={t("set.channels.apps")}>
        <div data-testid="settings-channels-list" className="set-rows">
          {CHANNEL_IDS.map((id) => {
            const now = channelState(id);
            // A setup the box is running for this channel (TASK-2148): said over whatever it answered before.
            const job = jobFor(id);
            // The words come after the state: a route that could not check must not have its "not set up" repeated here.
            const says = job ? job.status ?? job.title : now === "unknown" ? t("settings.checking") : now === "unreachable" ? t("settings.statusUnavailable") : now === "not-configured" ? channelWord(id) : channelWord(id) ?? t(HINT[id]);
            const repair = pluginRepairs.find((row) => canonicalPluginId(row.pluginId) === id);
            return (
              <div key={id}>
                <div style={{ display: "flex", alignItems: "center" }}>
                  {/* The row goes to the page; Retry is its SIBLING: a button may not hold another control. */}
                  <Row icon={PAGE_ICON[id]} label={t(PAGE_NAME[id])} help={t(HINT[id])} onPress={() => go(id)} testId={`settings-channel-${id}`} data={{ "data-state": job ? "configuring" : now }} pressRef={(el) => { channelRowRefs.current[id] = el; }}>
                    <Status tone={job ? "busy" : TONE[now]} testId={job ? `settings-channel-job-spinner-${id}` : undefined}>{says}</Status>
                  </Row>
                  {now === "unreachable" && !job && (
                    <Button kind="quiet" small testId={`settings-channel-retry-${id}`} aria-label={`${t("settings.retry")} — ${t(PAGE_NAME[id])}`} onClick={() => {
                      // Before anything re-renders: this button is about to go under its own
                      // click, and focus must land on the row rather than on <body>.
                      channelRowRefs.current[id]?.focus();
                      unsettleChannel(id);
                      void refresh[id]();
                    }}>{t("settings.retry")}</Button>
                  )}
                </div>
                {repair && (
                  <div className="k-host" style={{ padding: "0 18px 14px" }}>
                    <PluginRepairNotice repair={repair} onRepaired={() => {
                      // The row goes FIRST: the device has verified the repair, and the read
                      // right after a gateway restart is exactly the one that fails.
                      setPluginRepairs((rows) => rows.filter((row) => row.pluginId !== repair.pluginId));
                      void fetchPluginRepairs().then((rows) => { if (rows) setPluginRepairs(rows); });
                      void refresh[id]();
                    }} />
                  </div>
                )}
              </div>
            );
          })}
        </div>
      </Section>
      {/* The owner's Google account for the assistant's Calendar and Drive (TASK-1731).
          Draws nothing until the box has ClawBox's Google client. */}
      <div id="set-google" className="k-host"><GoogleConnectPanel /></div>
    </>
  );
}

/** The top of one chat app's page: the way back to the others, then its name. */
export function ChannelTop({ titleId, title, about, state, go, narrow }: Pick<PageProps, "titleId" | "state" | "go" | "narrow"> & { title: string; about: string }) {
  return (
    <div>
      {!narrow && <button type="button" className="k-back" style={{ margin: "-12px 0 4px -8px" }} onClick={() => go("channels")} data-testid="settings-channels-back"><span className="k-i material-symbols-rounded" aria-hidden="true">chevron_left</span>{state.t("set.channels")}</button>}
      <PageHeader id={titleId} title={title} about={about} />
    </div>
  );
}
