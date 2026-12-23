"use client";

import { useCallback, useRef, useState } from "react";
import type { PluginRepairInfo } from "@/components/PluginRepairNotice";
import type { ChannelId } from "../map";

/** What the four chat channels' status reads share: one answer wins, and "asked, no answer" is not "not asked". Moved as it was from SettingsApp (TASK-3907). */
export function useChannelReads() {
  /**
   * WHO NEEDS A CHANNEL'S STATUS.
   *
   * Not just that channel's own pane. The Channels hub draws a live dot and a
   * status line per channel from the very same state, and the four status
   * fetches used to be gated on `section === "<that channel>"` alone — so a
   * cold open of the hub asked nothing and drew every configured channel with
   * no dot and its static hint, exactly as if it were not set up. The owner
   * read that as "not configured" and it only corrected itself once he had
   * opened each pane.
   *
   * The reader stays the harness's own edition-aware status route
   * (/setup-api/<channel>/status); the hub and the pane just share it.
   *
   * ENTERING A PANE STILL RE-ASKS. An earlier revision gated each effect on a
   * boolean that was already `true` on the hub and stayed `true` in the pane,
   * so the channel was probed exactly once per Settings mount — and a status
   * that failed on the cold read could never be retried: the pane it opened
   * sat on its loading skeleton with no request outstanding. That is the
   * probe-once class this file is supposed to be rid of. Each effect keeps
   * `section` in its dependencies, as it did before the hub existed, so every
   * arrival at a channel is a fresh read; the routes' own memos absorb the
   * repeat.
   *
   * Cost: a cold hub open asks all four at once. The fan-out itself is not new
   * — `openclaw-channels.ts` already notes that on mobile, where the panels'
   * `!isMobile` escapes never return early, one section change re-reads every
   * channel — and what bounds it is server-side and per route, not uniform:
   * the shared `channels status` memo (15 s) on the OpenClaw edition, each
   * route's own `HERMES_PROBE_TTL` (15 s) on Hermes, plus 60 s bot-info caches
   * on Telegram and Discord. `/setup-api/email/status` has no memo and needs
   * none — it is a config read with no shell-out. Seeding every channel from
   * ONE `channels status` spawn is TASK-694.
   */
  /**
   * The newest status request per channel.
   *
   * The hub, the pane and every save can have reads in flight at once now that
   * arriving at a pane re-asks. Responses are not ordered, so an older one
   * landing last would write its stale answer over a newer one — turning a
   * just-saved channel back into "not configured". Each refresher claims a
   * generation before it fetches and writes nothing, not even the settled
   * mark, once it has been superseded.
   */
  const channelReqRef = useRef<Record<ChannelId, number>>({
    telegram: 0,
    email: 0,
    whatsapp: 0,
    discord: 0,
  });
  const claimChannelRead = useCallback(
    (id: ChannelId) => {
      const gen = channelReqRef.current[id] + 1;
      channelReqRef.current[id] = gen;
      return () => channelReqRef.current[id] === gen;
    },
    [],
  );

  /**
   * Channels whose status route has ANSWERED ONE WAY OR THE OTHER.
   *
   * All four refreshers deliberately keep the last known value when the route
   * 5xxs or the network drops, which is right for a pane that already has one.
   * On a cold hub open there is no last value, so without this a failed read is
   * indistinguishable from a read still in flight: the row would pulse "still
   * asking" for the life of the session over a question nobody is still asking.
   */
  const [settledChannels, setSettledChannels] = useState<ReadonlySet<ChannelId>>(
    () => new Set(),
  );
  const markChannelSettled = useCallback((id: ChannelId) => {
    setSettledChannels((prev) => (prev.has(id) ? prev : new Set(prev).add(id)));
  }, []);
  /**
   * Put a channel back to "being asked".
   *
   * Retrying an unreadable row otherwise changed nothing on screen for the two
   * seconds the CLI takes, and changed nothing again if it failed — a dead
   * press, twice. Dropping the settled mark first makes the row honestly
   * `unknown` ("Checking…", pulsing) for the duration and land on whichever
   * state is true afterwards.
   */
  const unsettleChannel = useCallback((id: ChannelId) => {
    setSettledChannels((prev) => {
      if (!prev.has(id)) return prev;
      const next = new Set(prev);
      next.delete(id);
      return next;
    });
  }, []);

  /**
   * The hub row's navigating button, per channel.
   *
   * A Retry is rendered only while its row is unreachable, so pressing it
   * unmounts it — and a focused element that disappears drops focus to
   * `<body>`, leaving a keyboard or screen-reader owner nowhere, twice: once
   * while the read runs and again when it lands. Focus moves here instead,
   * which is the control whose accessible name carries the channel's state, so
   * focus follows the answer rather than falling out of the page.
   */
  // TASK-606: what the boot script could not install or consent, so a
  // channel row can say why it is off and offer the harness's own repair.
  // Read once per Channels visit rather than polled: it changes at boot and
  // when the owner presses Retry, and both of those re-read it explicitly.
  const [pluginRepairs, setPluginRepairs] = useState<PluginRepairInfo[]>([]);
  const fetchPluginRepairs = useCallback(async (): Promise<PluginRepairInfo[] | null> => {
    try {
      const r = await fetch("/setup-api/plugins/repair", { cache: "no-store" });
      if (!r.ok) return null;
      const body = (await r.json()) as { repairs?: unknown };
      if (!Array.isArray(body.repairs)) return [];
      // EVERY ROW CHECKED, not just the array. This renders inside Settings, so
      // a row missing `pluginId` or `reason` is not a missing badge — it is a
      // throw that takes the whole Settings window down.
      return body.repairs.filter((row): row is PluginRepairInfo => {
        const r = row as PluginRepairInfo | null;
        return !!r && typeof r === "object"
          && typeof r.pluginId === "string"
          && typeof r.reason === "string"
          && (r.stage === "install" || r.stage === "consent" || r.stage === "not-installed");
      });
    } catch {
      // A box that cannot answer keeps the rows exactly as they were.
      return null;
    }
  }, []);

  const channelRowRefs = useRef<Partial<Record<ChannelId, HTMLButtonElement | null>>>({});
  /** The WhatsApp pane's own root, for the same reason. */
  const whatsappPaneRef = useRef<HTMLDivElement | null>(null);

  return {
    channelReqRef,
    claimChannelRead,
    settledChannels,
    setSettledChannels,
    markChannelSettled,
    unsettleChannel,
    pluginRepairs,
    setPluginRepairs,
    fetchPluginRepairs,
    channelRowRefs,
    whatsappPaneRef,
  };
}
