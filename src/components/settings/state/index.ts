"use client";

import { useCallback, useEffect } from "react";
import { useSettingsJobs } from "@/hooks/useSettingsJobs";
import { CHANNEL_SETUP_GROUP } from "@/lib/background-task-kinds";
import type { SettingsJob } from "@/lib/settings-job-client";
import { isChannel, type ChannelId } from "../map";
import type { SettingsContext } from "./context";
import { useAiStatus } from "./use-ai-status";
import { useBoxFigures } from "./use-box-figures";
import { useChannelReads } from "./use-channel-reads";
import { useDiscord } from "./use-discord";
import { useEmail } from "./use-email";
import { useFactoryReset } from "./use-factory-reset";
import { useNetwork } from "./use-network";
import { useOnline } from "./use-online";
import { useOwnerPassword } from "./use-owner-password";
import { useTelegram } from "./use-telegram";
import { useWhatsapp } from "./use-whatsapp";

/** receiving, set up but silent, not set up, still asking, asked without an answer. */
export type ChannelState = "connected" | "silent" | "not-configured" | "unknown" | "unreachable";

/**
 * Everything Settings knows, whatever page is on screen: a page that is left
 * loses neither what was typed nor the work it started. Each part is a file
 * beside this one and asks the box only while a page shows it.
 */
export function useSettingsState(context: SettingsContext) {
  const { t, page, reads, later } = context;
  const channels = useChannelReads();
  const network = useNetwork(context);
  const ownerPassword = useOwnerPassword(context);
  const ai = useAiStatus(context);
  const online = useOnline(context);
  const figures = useBoxFigures(context);
  const telegram = useTelegram({ ...context, channels });
  const email = useEmail({ ...context, channels });
  const whatsapp = useWhatsapp({ ...context, channels });
  const discord = useDiscord({ ...context, channels });
  const reset = useFactoryReset(context);

  const { refreshTelegramStatus, refreshPairing, tgConfigured, tgReceiving, tgBotInfo } = telegram;
  const { refreshEmailStatus, emailStatus } = email;
  const { refreshWhatsapp, waStatus } = whatsapp;
  const { refreshDiscordStatus, dcConfigured, dcReceiving, dcState, dcBotName } = discord;

  /*
   * The channel's setup is the BOX's work (TASK-2148): every save, connect and
   * disconnect goes through `settingsJobFetch`, which asks its route for
   * a job of the box (src/lib/settings-jobs.ts) and follows it — so closing
   * Settings half-way loses neither the work nor its verdict, and the
   * desktop's corner card shows it meanwhile. Reopened (or opened in another
   * tab, on another device), Settings reads the channel jobs the box runs:
   * the channel shows as being set up, its page draws the job's progress
   * and holds its controls, and the channel's own status is read again the
   * moment the job ends.
   */
  const onChannelJobsEnded = useCallback((ended: SettingsJob[]) => {
    const subjects = new Set(ended.map((job) => job.subject));
    // One the box no longer keeps ended too, and says nothing of which.
    const every = subjects.size === 0;
    if (every || subjects.has("telegram")) {
      void refreshTelegramStatus();
      void refreshPairing();
    }
    if (every || subjects.has("email")) void refreshEmailStatus();
    if (every || subjects.has("whatsapp")) void refreshWhatsapp();
    if (every || subjects.has("discord")) void refreshDiscordStatus();
  }, [refreshTelegramStatus, refreshPairing, refreshEmailStatus, refreshWhatsapp, refreshDiscordStatus]);
  const { running: channelJob } = useSettingsJobs(CHANNEL_SETUP_GROUP, { enabled: reads && later, onEnded: onChannelJobsEnded });
  const jobFor = (id: ChannelId): SettingsJob | null => (channelJob?.subject === id ? channelJob : null);

  // Read when the list of chat apps or one of them is on screen — the two
  // places the badge can appear — and not on every page, since it costs a
  // request that answers nothing anywhere else.
  const { fetchPluginRepairs, setPluginRepairs } = channels;
  useEffect(() => {
    if (!reads || (page !== "channels" && !isChannel(page))) return;
    // `alive` because the answer comes back after an await and a page is left by opening another one.
    let alive = true;
    void fetchPluginRepairs().then((rows) => { if (alive && rows) setPluginRepairs(rows); });
    return () => { alive = false; };
  }, [reads, page, fetchPluginRepairs, setPluginRepairs]);

  /** Holds a working account. */
  const connected: Record<ChannelId, boolean> = { telegram: tgConfigured === true, email: emailStatus?.configured === true, whatsapp: waStatus?.state === "paired", discord: dcConfigured === true };
  /** The box has answered for it: "we have not asked" must never read as "not set up". */
  const known: Record<ChannelId, boolean> = { telegram: tgConfigured !== null, email: emailStatus !== null, whatsapp: waStatus !== null, discord: dcConfigured !== null };
  /** As the channel's own route says; null when it does not say, which is not a no (Telegram on OpenClaw, email). */
  const receiving: Record<ChannelId, boolean | null> = { telegram: tgReceiving, email: null, whatsapp: waStatus?.receiving ?? null, discord: dcReceiving };
  const channelState = (id: ChannelId): ChannelState => {
    if (known[id]) return !connected[id] ? "not-configured" : receiving[id] === false ? "silent" : "connected";
    // Nothing known and a read outstanding (a Retry's included), or a read that came back empty.
    return channels.settledChannels.has(id) ? "unreachable" : "unknown";
  };
  /** What an answered channel says of itself, in a few words; null when it has not answered. */
  const channelWord = (id: ChannelId): string | null => {
    if (!known[id]) return null;
    if (id === "whatsapp" && waStatus) {
      if (!waStatus.supported) return t("settings.whatsappUnavailable");
      if (waStatus.state === "paired") return waStatus.receiving ? t("settings.whatsappActive") : t("settings.whatsappPairedIdle");
      return waStatus.state === "enabled_not_paired" ? t("settings.whatsappEnabledNotPaired") : t("settings.notConfigured");
    }
    if (!connected[id]) return t("settings.notConfigured");
    if (id === "email") return emailStatus?.address ?? null;
    // What the owner has to act on comes before the bot's name.
    if (id === "telegram") return tgReceiving === false ? t("settings.channelNotReceiving") : tgBotInfo?.username ? `@${tgBotInfo.username}` : t("settings.botConnected");
    if (dcState === "intents-missing") return t("settings.discordStateIntentsMissing");
    if (dcState === "denied-no-allowlist") return t("settings.discordStateDenied");
    if (dcState === "offline") return t("settings.discordStateOffline");
    return dcBotName || t("settings.botConnected");
  };

  return { ...context, channels, online, network, ownerPassword, ai, figures, telegram, email, whatsapp, discord, reset, jobFor, channelState, channelWord };
}
export type SettingsState = ReturnType<typeof useSettingsState>;
