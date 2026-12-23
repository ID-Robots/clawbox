"use client";

import { useCallback, useEffect, useRef, useState } from "react";
import { settingsJobFetch } from "@/lib/settings-job-client";
import type { ChannelReads } from "./channels-type";
import { asksForChannel } from "../map";
import type { SettingsContext } from "./context";

// The four states GET /setup-api/discord/status can report, each with exactly
// one remedy in the UI. "connected" is the only one that may render as live.
const DISCORD_STATES = ["connected", "intents-missing", "denied-no-allowlist", "offline"] as const;

/** How often the panel asks whether an invited bot has joined a server. */
const DISCORD_INVITE_POLL_MS = 4_000;

/**
 * The box's invite link, or null. Only Discord's own OAuth2 address with a
 * numeric client id ever reaches an href, whatever a response carried.
 */
function safeDiscordInviteUrl(value: unknown): string | null {
  return typeof value === "string" &&
    /^https:\/\/discord\.com\/oauth2\/authorize\?client_id=\d{15,25}&[A-Za-z0-9=&+._-]*$/.test(value)
    ? value
    : null;
}

type DiscordConnectionState = (typeof DISCORD_STATES)[number];

function isDiscordState(value: unknown): value is DiscordConnectionState {
  return typeof value === "string" && (DISCORD_STATES as readonly string[]).includes(value);
}

/** One row of the "who may talk to the assistant" picker. */
interface DiscordMemberOption {
  id: string;
  displayName: string;
  username: string;
  isOwner: boolean;
  guildName: string;
}

function toDiscordMembers(value: unknown): DiscordMemberOption[] {
  if (!Array.isArray(value)) return [];
  const out: DiscordMemberOption[] = [];
  for (const entry of value) {
    if (typeof entry !== "object" || entry === null) continue;
    const m = entry as Record<string, unknown>;
    if (typeof m.id !== "string") continue;
    out.push({
      id: m.id,
      displayName: typeof m.displayName === "string" ? m.displayName : "",
      username: typeof m.username === "string" ? m.username : "",
      isOwner: m.isOwner === true,
      guildName: typeof m.guildName === "string" ? m.guildName : "",
    });
  }
  return out;
}

/** Discord: the bot, its invitation, who may write. Moved as it was from SettingsApp (TASK-3907). */
export function useDiscord({ t, reads, page, channels }: SettingsContext & { channels: ChannelReads }) {
  const { claimChannelRead, markChannelSettled, unsettleChannel } = channels;
  /* ── Discord ── */
  // Three things can leave a Discord bot configured and silent, and only the
  // first was ever visible here:
  //   * the token is dead                  -> dcTokenRejected
  //   * MESSAGE CONTENT was never enabled  -> dcIntentsMissing / state
  //     "intents-missing"
  //   * nothing is on the allowlist        -> state "denied-no-allowlist",
  //     fixed by the member picker below
  // The status card renders exactly one of the four states the route reports,
  // each next to the one thing that fixes it.
  const [dcToken, setDcToken] = useState("");
  const [dcShowToken, setDcShowToken] = useState(false);
  const [dcSaving, setDcSaving] = useState(false);
  const [dcStatus, setDcStatus] = useState<{ type: "success" | "error"; message: string } | null>(null);
  const [dcConfigured, setDcConfigured] = useState<boolean | null>(null);
  /** As `/setup-api/discord/status` reports it (`state === "connected"`). Tri-state, see `tgReceiving`. */
  const [dcReceiving, setDcReceiving] = useState<boolean | null>(null);
  const [dcBotName, setDcBotName] = useState<string | null>(null);
  // Discord itself said the stored token is dead — surfaced even while the
  // section otherwise reads "configured", because nothing else would explain a
  // bot that is set up and silent.
  const [dcTokenRejected, setDcTokenRejected] = useState(false);
  const [dcReconfigure, setDcReconfigure] = useState(false);
  // The invite link comes from the box, which reads the application id off the
  // token — the owner never types one. `dcNeedsInvite` is the step between a
  // saved token and a working bot: the bot is in no server yet, so the panel
  // offers the link and finishes the setup itself once the bot has joined.
  const [dcInviteUrl, setDcInviteUrl] = useState<string | null>(null);
  // "first": the bot is in no server, done as soon as it is in one.
  // "another": opened from a working bot's link, done when a NEW server was set up.
  const [dcNeedsInvite, setDcNeedsInvite] = useState<false | "first" | "another">(false);
  // What the gateway actually reports, not what a stored token implies.
  const [dcState, setDcState] = useState<DiscordConnectionState | null>(null);
  // The picker. `dcMembers` is what the bot can see; `dcSelected` is what the
  // owner has ticked. Both come back from configure and from status.
  const [dcMembers, setDcMembers] = useState<DiscordMemberOption[]>([]);
  const [dcSelected, setDcSelected] = useState<string[]>([]);
  const [dcAllowlistSupported, setDcAllowlistSupported] = useState(true);
  const [dcAllowAllUsers, setDcAllowAllUsers] = useState(false);
  const [dcMembersSaving, setDcMembersSaving] = useState(false);
  // Set when the preflight refused the save. Kept until the next save attempt
  // so the fix instructions stay on screen while the owner follows them.
  const [dcIntentsMissing, setDcIntentsMissing] = useState<string[] | null>(null);
  const [dcMembersUnavailable, setDcMembersUnavailable] = useState(false);
  const dcSaveControllerRef = useRef<AbortController | null>(null);

  const refreshDiscordStatus = useCallback(async () => {
    const isCurrent = claimChannelRead("discord");
    try {
      const r = await fetch("/setup-api/discord/status", { cache: "no-store" });
      if (!isCurrent()) return;
      if (!r.ok) {
        // Transient error — keep the last known state rather than flashing
        // "not configured" at someone whose bot is fine.
        console.warn("[discord] /setup-api/discord/status returned", r.status);
        return;
      }
      const d = await r.json();
      if (!isCurrent()) return;
      setDcConfigured(d.configured ?? false);
      setDcReceiving(typeof d.receiving === "boolean" ? d.receiving : null);
      setDcBotName(typeof d.username === "string" ? d.username : null);
      setDcTokenRejected(d.tokenRejected === true);
      setDcInviteUrl(safeDiscordInviteUrl(d.inviteUrl));
      setDcState(isDiscordState(d.state) ? d.state : null);
      setDcAllowlistSupported(d.allowlistSupported !== false);
      setDcAllowAllUsers(d.allowAllUsers === true);
      // The server owns the allowlist; the picker only ever proposes a change.
      if (Array.isArray(d.allowedUserIds)) {
        setDcSelected(d.allowedUserIds.filter((id: unknown) => typeof id === "string"));
      }
    } catch (err) {
      console.warn("[discord] refresh failed:", err);
    } finally {
      if (isCurrent()) markChannelSettled("discord");
    }
  }, [markChannelSettled, claimChannelRead]);

  // The member list costs Discord API calls, so it is fetched only while the
  // Discord section is actually open — never from the status poll that backs
  // the sidebar subtitle.
  const refreshDiscordMembers = useCallback(async () => {
    try {
      const r = await fetch("/setup-api/discord/members", { cache: "no-store" });
      if (!r.ok) return;
      const d = await r.json();
      if (d.supported === false) {
        setDcAllowlistSupported(false);
        return;
      }
      if (d.configured === false) return;
      setDcMembers(toDiscordMembers(d.members));
      setDcMembersUnavailable(d.available === false);
      if (Array.isArray(d.allowedUserIds)) {
        setDcSelected(d.allowedUserIds.filter((id: unknown) => typeof id === "string"));
      }
    } catch (err) {
      console.warn("[discord] member refresh failed:", err);
    }
  }, []);

  // Unsettle-then-read, as on the Telegram effect above.
  useEffect(() => {
    if (!reads || !asksForChannel(page, "discord")) return;
    unsettleChannel("discord");
    // eslint-disable-next-line react-hooks/set-state-in-effect -- the read this effect starts; moved as it was
    refreshDiscordStatus();
  }, [reads, page, refreshDiscordStatus, unsettleChannel]);

  useEffect(() => {
    if (page !== "discord") return;
    if (!dcConfigured) return;
    // eslint-disable-next-line react-hooks/set-state-in-effect -- the read this effect starts; moved as it was
    refreshDiscordMembers();
  }, [page, dcConfigured, refreshDiscordMembers]);

  useEffect(() => () => dcSaveControllerRef.current?.abort(), []);

  /** Warning tokens the configure route returns, mapped to translated copy. */
  const discordWarningText = (warning: unknown): string | null => {
    if (warning === "restart_pending") return t("settings.discordSavedRestartPending");
    if (warning === "no_allowed_users") return t("settings.discordSavedNoUsers");
    if (warning === "members_unavailable") return t("settings.discordMembersUnavailable");
    if (warning === "server_members_intent") return t("settings.discordMembersUnavailable");
    // The OpenClaw channel-plugin states. The two install failures share one
    // sentence on purpose — the codes differ so a support log can tell a
    // refused install from a slow one, but the remedy the owner acts on is the
    // same: check the connection and save again.
    if (warning === "plugin_install_failed" || warning === "plugin_install_timeout") {
      return t("settings.discordSavePluginFailed");
    }
    if (warning === "token_unresolved") return t("settings.discordSaveTokenUnresolved");
    if (warning === "channel_unverified") return t("settings.discordSaveUnverified");
    if (warning === "not_connected") return t("settings.discordSaveNotConnected");
    return null;
  };

  // While the bot is in no server, ask the box every few seconds whether it has
  // joined one. The `{sync:true}` save is a no-op until it has, and then gives
  // the server's owner access and restarts the channel — the step the owner
  // used to do by telling the agent in the chat.
  useEffect(() => {
    if (page !== "discord" || !dcNeedsInvite) return;
    let cancelled = false;
    let inFlight = false;
    const tick = async () => {
      if (inFlight) return;
      inFlight = true;
      try {
        const res = await fetch("/setup-api/discord/configure", {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ sync: true }),
        });
        const data = await res.json().catch(() => ({}));
        if (cancelled || !res.ok || data.needsInvite !== false) return;
        if (dcNeedsInvite === "another" && data.changed !== true) return;
        setDcNeedsInvite(false);
        setDcStatus({
          type: data.warning ? "error" : "success",
          message: discordWarningText(data.warning) ?? t("settings.discordInviteDone"),
        });
        refreshDiscordStatus();
        refreshDiscordMembers();
      } catch {
        // Offline for a moment — the next tick asks again.
      } finally {
        inFlight = false;
      }
    };
    const timer = setInterval(tick, DISCORD_INVITE_POLL_MS);
    return () => {
      cancelled = true;
      clearInterval(timer);
    };
    // discordWarningText and t are recreated each render and read only when a
    // tick lands; re-arming the interval for them would reset the clock.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [page, dcNeedsInvite, refreshDiscordStatus, refreshDiscordMembers]);

  const saveDiscord = async () => {
    if (!dcToken.trim()) {
      setDcStatus({ type: "error", message: t("settings.enterToken") });
      return;
    }
    dcSaveControllerRef.current?.abort();
    const controller = new AbortController();
    dcSaveControllerRef.current = controller;
    setDcSaving(true);
    setDcStatus(null);
    setDcIntentsMissing(null);
    try {
      const res = await settingsJobFetch("/setup-api/discord/configure", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ botToken: dcToken.trim() }),
        signal: controller.signal,
      });
      if (controller.signal.aborted) return;
      const data = await res.json().catch(() => ({}));
      if (!res.ok || !data.success) {
        // The preflight refusal is not a sentence, it is a checklist — render
        // the four steps rather than a one-line error nobody can act on.
        if (data.code === "intents_missing") {
          setDcInviteUrl(safeDiscordInviteUrl(data.inviteUrl));
          setDcIntentsMissing(
            Array.isArray(data.missingIntents)
              ? data.missingIntents.filter((i: unknown) => typeof i === "string")
              : [],
          );
          setDcStatus({ type: "error", message: t("settings.discordStateIntentsMissingHint") });
          return;
        }
        // A blocking channel state: the credential IS saved, the channel is
        // just not reachable yet, and the panel can say which of the four
        // reasons it was. Falling through to "failed to save" here would be
        // both wrong (it did save) and unactionable.
        const blocked = discordWarningText(data.code);
        if (blocked) {
          setDcStatus({ type: "error", message: blocked });
          setDcInviteUrl(safeDiscordInviteUrl(data.inviteUrl));
          setDcNeedsInvite(data.needsInvite === true ? "first" : false);
          setDcConfigured(true);
          setDcToken("");
          setDcReconfigure(false);
          refreshDiscordStatus();
          return;
        }
        // The route already phrases its other errors for a person (bad token vs
        // "couldn't reach Discord"), so show them rather than a generic line.
        setDcStatus({ type: "error", message: data.error || t("settings.failedSave") });
        return;
      }
      setDcStatus({
        type: data.warning ? "error" : "success",
        message: discordWarningText(data.warning) ?? t("settings.discordConfigured"),
      });
      setDcConfigured(true);
      setDcTokenRejected(false);
      setDcInviteUrl(safeDiscordInviteUrl(data.inviteUrl));
      setDcNeedsInvite(data.needsInvite === true ? "first" : false);
      setDcBotName(typeof data.username === "string" ? data.username : null);
      setDcMembers(toDiscordMembers(data.members));
      setDcMembersUnavailable(data.warning === "members_unavailable");
      setDcAllowlistSupported(data.allowlistSupported !== false);
      if (Array.isArray(data.allowedUserIds)) {
        setDcSelected(data.allowedUserIds.filter((id: unknown) => typeof id === "string"));
      }
      setDcReconfigure(false);
      setDcToken("");
      refreshDiscordStatus();
    } catch (err) {
      if (err instanceof DOMException && err.name === "AbortError") return;
      setDcStatus({ type: "error", message: t("settings.failedSave") });
    } finally {
      if (!controller.signal.aborted) setDcSaving(false);
    }
  };

  const toggleDiscordMember = (id: string) => {
    setDcStatus(null);
    setDcSelected((current) =>
      current.includes(id) ? current.filter((entry) => entry !== id) : [...current, id],
    );
  };

  /**
   * Save the picker on its own — the token is already stored, so this is the
   * one write that turns a connected-but-denying bot into a working one.
   */
  const saveDiscordMembers = async () => {
    setDcMembersSaving(true);
    setDcStatus(null);
    try {
      const res = await settingsJobFetch("/setup-api/discord/configure", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ allowedUserIds: dcSelected }),
      });
      const data = await res.json().catch(() => ({}));
      if (!res.ok || !data.success) {
        setDcStatus({
          type: "error",
          message:
            data.code === "empty_allowlist"
              ? t("settings.discordMembersEmptyWarning")
              : data.error || t("settings.failedSave"),
        });
        return;
      }
      setDcStatus({
        type: data.warning ? "error" : "success",
        message: discordWarningText(data.warning) ?? t("settings.discordConfigured"),
      });
      refreshDiscordStatus();
    } catch {
      setDcStatus({ type: "error", message: t("settings.failedSave") });
    } finally {
      setDcMembersSaving(false);
    }
  };

  return {
    dcToken,
    setDcToken,
    dcShowToken,
    setDcShowToken,
    dcSaving,
    setDcSaving,
    dcStatus,
    setDcStatus,
    dcConfigured,
    setDcConfigured,
    dcReceiving,
    setDcReceiving,
    dcBotName,
    setDcBotName,
    dcTokenRejected,
    setDcTokenRejected,
    dcReconfigure,
    setDcReconfigure,
    dcInviteUrl,
    setDcInviteUrl,
    dcNeedsInvite,
    setDcNeedsInvite,
    dcState,
    setDcState,
    dcMembers,
    setDcMembers,
    dcSelected,
    setDcSelected,
    dcAllowlistSupported,
    setDcAllowlistSupported,
    dcAllowAllUsers,
    setDcAllowAllUsers,
    dcMembersSaving,
    setDcMembersSaving,
    dcIntentsMissing,
    setDcIntentsMissing,
    dcMembersUnavailable,
    setDcMembersUnavailable,
    dcSaveControllerRef,
    refreshDiscordStatus,
    refreshDiscordMembers,
    discordWarningText,
    saveDiscord,
    toggleDiscordMember,
    saveDiscordMembers,
  };
}
