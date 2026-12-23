"use client";

import { useCallback, useEffect, useRef, useState } from "react";
import { settingsJobFetch } from "@/lib/settings-job-client";
import { isPairingToken, normalizePairingToken, samePairingToken } from "@/lib/telegram-pairing-token";
import type { ChannelReads } from "./channels-type";
import { asksForChannel } from "../map";
import type { SettingsContext } from "./context";

/** Telegram: the bot, who may write to it, the live progress. Moved as it was from SettingsApp (TASK-3907). */
export function useTelegram({ t, reads, page, channels }: SettingsContext & { channels: ChannelReads }) {
  const { claimChannelRead, markChannelSettled, unsettleChannel } = channels;
  /* ── Telegram ── */
  const [tgToken, setTgToken] = useState("");
  const [tgShowToken, setTgShowToken] = useState(false);
  const [tgSaving, setTgSaving] = useState(false);
  const [tgConfiguring, setTgConfiguring] = useState(false);
  const [tgStatus, setTgStatus] = useState<{ type: "success" | "error"; message: string } | null>(null);
  const [tgConfigured, setTgConfigured] = useState<boolean | null>(null);
  /**
   * Whether Telegram is actually RECEIVING, as `/setup-api/telegram/status`
   * reports it — `configured && gateway.running` on Hermes.
   *
   * TRI-STATE, and the third state is the point: the OpenClaw branch of that
   * route answers `{ configured: true, ...info }` with no `receiving` key at
   * all, so a missing field means "this box cannot say", never "no". Reading
   * it as false would blank the dot on every OpenClaw box — the same false
   * failure inverted.
   */
  const [tgReceiving, setTgReceiving] = useState<boolean | null>(null);
  const [tgBotInfo, setTgBotInfo] = useState<{ username?: string; firstName?: string; link?: string } | null>(null);
  const [tgReconfigure, setTgReconfigure] = useState(false);
  // Promise the overlay awaits before declaring "ready". Resolves when
  // POST /telegram/configure returns success; rejects on failure. This
  // prevents the overlay from completing based on gateway-health alone —
  // during the restart window the old gateway can still answer /health
  // until it actually goes down, which would falsely flash "ready" at
  // the user before the new bot is live.
  const [tgConfigurePromise, setTgConfigurePromise] = useState<Promise<void> | undefined>(undefined);
  const tgSaveControllerRef = useRef<AbortController | null>(null);
  // Telegram progress streaming (the live "Bubbling…" tool-progress drafts).
  // null = loading; default ON when unset on the device.
  const [tgStreaming, setTgStreaming] = useState<boolean | null>(null);
  const [tgStreamingPending, setTgStreamingPending] = useState(false);
  // The route answers "saved, but not live yet" in two shapes — 200 while the
  // gateway is still coming back, 502 when the restart was refused — and the
  // switch keeps its new position for both. Without this the owner saw a
  // toggle that had moved and nothing saying it was not applied.
  const [tgStreamingNotice, setTgStreamingNotice] = useState<string | null>(null);
  // Telegram pairing / user-access state.
  const [tgApproved, setTgApproved] = useState<Array<{ id: string; name?: string }>>([]);
  const [tgPending, setTgPending] = useState<Array<{ code?: string; id?: string; name?: string; createdAt?: string }> | null>(null);
  const [tgPendingLoading, setTgPendingLoading] = useState(false);
  const [tgPairingCode, setTgPairingCode] = useState("");
  const [tgApproving, setTgApproving] = useState(false);
  const [tgPairingStatus, setTgPairingStatus] = useState<{ type: "success" | "error"; message: string } | null>(null);

  const refreshTelegramStatus = useCallback(async () => {
    const isCurrent = claimChannelRead("telegram");
    try {
      const r = await fetch("/setup-api/telegram/status", { cache: "no-store" });
      if (!isCurrent()) return;
      if (!r.ok) {
        // Don't clobber existing state on a transient error (gateway
        // restarting, 5xx, etc.) — keep the last known bot info visible.
        console.warn("[telegram] /setup-api/telegram/status returned", r.status);
        return;
      }
      const d = await r.json();
      if (!isCurrent()) return;
      setTgConfigured(d.configured ?? false);
      setTgReceiving(typeof d.receiving === "boolean" ? d.receiving : null);
      if (d.configured && d.username) {
        setTgBotInfo({ username: d.username, firstName: d.firstName, link: d.link });
      } else {
        setTgBotInfo(null);
      }
    } catch (err) {
      // Network error — likewise keep the last known state instead of
      // flashing "not configured" at the user mid-restart.
      console.warn("[telegram] refresh failed:", err);
    } finally {
      if (isCurrent()) markChannelSettled("telegram");
    }
  }, [markChannelSettled, claimChannelRead]);

  const refreshPairing = useCallback(async () => {
    try {
      const r = await fetch("/setup-api/telegram/pairing", { cache: "no-store" });
      if (!r.ok) return;
      const d = await r.json();
      if (Array.isArray(d.approved)) setTgApproved(d.approved);
    } catch {
      // keep last known approved list on a transient error
    }
  }, []);

  // The status the hub's dot and the pane's card both read.
  //
  // `unsettleChannel` first, and never without the read that follows it: a
  // channel whose hub read failed keeps its settled mark, so entering its pane
  // drew "Could not check" for the whole duration of the pane's OWN fresh read
  // and only then flipped. That is the round-3 pulse pointing the other way —
  // claiming the question is unanswerable while it is being asked. The other
  // three status effects below do the same, for the same reason.
  useEffect(() => {
    if (!reads || !asksForChannel(page, "telegram")) return;
    unsettleChannel("telegram");
    // eslint-disable-next-line react-hooks/set-state-in-effect -- the read this effect starts; moved as it was
    refreshTelegramStatus();
  }, [reads, page, refreshTelegramStatus, unsettleChannel]);

  // Pane-only detail — the approved list and the streaming toggle have no
  // reader on the hub, so the hub must not pay for them.
  useEffect(() => {
    if (!reads || page !== "telegram") return;
    // eslint-disable-next-line react-hooks/set-state-in-effect -- the read this effect starts; moved as it was
    refreshPairing();
    fetch("/setup-api/telegram/streaming", { cache: "no-store" })
      .then((r) => (r.ok ? r.json() : null))
      .then((d) => setTgStreaming(d ? d.enabled !== false : true))
      .catch(() => setTgStreaming(true));
  }, [reads, page, refreshPairing]);

  // Refresh the approved/pending lists when an approval happens anywhere (e.g.
  // the desktop popup) so the Settings list updates without a manual reload.
  useEffect(() => {
    const onApproved = (e: Event) => {
      const code = (e as CustomEvent<{ code?: string }>).detail?.code;
      refreshPairing();
      if (code) setTgPending((prev) => (prev ? prev.filter((req) => !samePairingToken(req.code, code)) : prev));
    };
    window.addEventListener("clawbox:telegram-approved", onApproved);
    return () => window.removeEventListener("clawbox:telegram-approved", onApproved);
  }, [refreshPairing]);

  const toggleTelegramStreaming = useCallback(async (next: boolean) => {
    const prev = tgStreaming;
    setTgStreamingPending(true);
    setTgStreamingNotice(null);
    setTgStreaming(next); // optimistic
    try {
      const res = await settingsJobFetch("/setup-api/telegram/streaming", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ enabled: next }),
      });
      const body = (await res.json().catch(() => ({}))) as { warning?: unknown };
      const warning = typeof body.warning === "string" && body.warning ? body.warning : null;
      // 502 = saved, but not serving it yet; the setting IS persisted, so keep
      // the optimistic value rather than reverting. The WARNING is required, not
      // the status alone — a cloudflared or nginx 502 has an HTML body that the
      // `.catch` turns into `{}`, and a request that may never have reached the
      // box must not be rendered as a save. Same guard as
      // /setup-api/providers/default and ChatPopup apply to the same hazard.
      if (!res.ok && !(res.status === 502 && warning)) {
        setTgStreaming(prev); // revert on a real failure
        return;
      }
      if (warning) setTgStreamingNotice(warning);
    } catch {
      setTgStreaming(prev);
    } finally {
      setTgStreamingPending(false);
    }
  }, [tgStreaming]);

  const loadPending = useCallback(async () => {
    setTgPendingLoading(true);
    setTgPairingStatus(null);
    try {
      const r = await fetch("/setup-api/telegram/pairing?pending=1", { cache: "no-store" });
      const d = await r.json();
      if (r.ok) {
        setTgPending(Array.isArray(d.pending) ? d.pending : []);
        if (Array.isArray(d.approved)) setTgApproved(d.approved);
      } else {
        setTgPairingStatus({ type: "error", message: d.error || t("settings.pairingCheckFailed") });
      }
    } catch {
      setTgPairingStatus({ type: "error", message: t("settings.pairingCheckFailed") });
    } finally {
      setTgPendingLoading(false);
    }
  }, [t]);

  const approvePairingCode = useCallback(async (rawCode: string) => {
    // Either the 8-char code the bot DM'd, or a Hermes request id from the
    // pending list — see src/lib/telegram-pairing-token.ts.
    const code = normalizePairingToken(rawCode);
    if (!isPairingToken(code)) {
      setTgPairingStatus({ type: "error", message: t("settings.pairingInvalidCode") });
      return;
    }
    setTgApproving(true);
    setTgPairingStatus(null);
    try {
      const r = await fetch("/setup-api/telegram/pairing", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ code }),
      });
      const d = await r.json();
      if (r.ok && d.success) {
        if (Array.isArray(d.approved)) setTgApproved(d.approved);
        setTgPairingCode("");
        setTgPending((prev) => (prev ? prev.filter((req) => !samePairingToken(req.code, code)) : prev));
        window.dispatchEvent(new CustomEvent("clawbox:telegram-approved", { detail: { code } }));
        setTgPairingStatus({ type: "success", message: t("settings.pairingApproveSuccess") });
      } else {
        setTgPairingStatus({ type: "error", message: d.error || t("settings.pairingApproveFailed") });
      }
    } catch {
      setTgPairingStatus({ type: "error", message: t("settings.pairingApproveFailed") });
    } finally {
      setTgApproving(false);
    }
  }, [t]);

  /** The box did not come back in time: the save is called off, and the page says so. */
  const giveUpSaving = () => {
    tgSaveControllerRef.current?.abort();
    tgSaveControllerRef.current = null;
    setTgSaving(false);
    setTgConfiguring(false);
    setTgConfigurePromise(undefined);
    setTgStatus({ type: "error", message: t("settings.connectionFailed") });
    void refreshTelegramStatus();
  };

  const saveTelegram = async () => {
    if (!tgToken.trim()) {
      setTgStatus({ type: "error", message: t("settings.enterToken") });
      return;
    }
    tgSaveControllerRef.current?.abort();
    const controller = new AbortController();
    tgSaveControllerRef.current = controller;
    setTgSaving(true);
    setTgConfiguring(true);
    setTgStatus(null);

    // Resolver/rejecter exposed so the overlay can await the configure
    // outcome in parallel with its own gateway-health poll. Only when
    // BOTH succeed does the overlay transition to its final "ready"
    // phase — see TelegramConfiguringOverlay's `waitFor` prop.
    const {
      promise: configurePromise,
      resolve: configureResolve,
      reject: configureReject,
    } = Promise.withResolvers<void>();
    // Swallow the rejection at the promise level so unhandled-rejection
    // doesn't fire; the overlay handles the failed state via its own
    // error path (we also call setTgConfiguring(false) below).
    configurePromise.catch(() => {});
    setTgConfigurePromise(configurePromise);

    try {
      const res = await settingsJobFetch("/setup-api/telegram/configure", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ botToken: tgToken.trim() }),
        signal: controller.signal,
      });
      if (controller.signal.aborted) {
        configureReject(new Error("aborted"));
        return;
      }
      const data = await res.json().catch(() => ({}));
      // 502 = the token was saved but the gateway is not serving it yet, and
      // that must not be reported as a failed save — the same split
      // /telegram/streaming makes for the same condition. The exception is
      // qualified by the BODY, not by the status alone: the route's own
      // `success` AND the warning that explains the 502. A cloudflared or nginx
      // 502 has an HTML body, which the `.catch` above turns into `{}`, and a
      // request that may never have reached the box must stay the failure it is
      // — reported in the card's own words rather than as a JSON parse error
      // from an unguarded `res.json()`. Same guard as /telegram/streaming,
      // /setup-api/providers/default and ChatPopup apply to the same hazard.
      const gatewayPending =
        res.status === 502 &&
        data.success === true &&
        typeof data.warning === "string" &&
        data.warning.length > 0;
      if (!res.ok && !gatewayPending) {
        configureReject(new Error(data.error || "configure failed"));
        setTgConfiguring(false);
        setTgStatus({ type: "error", message: data.error || t("settings.failedSave") });
        return;
      }
      if (controller.signal.aborted) {
        configureReject(new Error("aborted"));
        return;
      }
      if (data.success) {
        configureResolve();
        // On a warning the token is stored but nothing is serving it YET, and
        // this is not the component that gets to decide how that ends:
        // TelegramConfiguringOverlay is still mounted and still polling gateway
        // health on its own deadline. It calls onDone when the gateway comes up
        // (often seconds after this 502) and onTimeout, which sets the failure
        // message, when it does not. Writing a verdict here would leave a red
        // "will apply on next restart" sitting under a card that has since
        // flipped to configured. One adjudicator, and it is the overlay.
        if (!data.warning) {
          setTgStatus({ type: "success", message: t("settings.telegramConfigured") });
        }
        setTgConfigured(true);
        setTgReconfigure(false);
        setTgToken("");
        // A token change resets the allowlist server-side; clear the lists
        // optimistically and re-fetch so the UI reflects the fresh bot without
        // a manual reload.
        if (data.reset) {
          setTgApproved([]);
          setTgPending(null);
          setTgPairingStatus(null);
        }
        refreshPairing();
      } else {
        configureReject(new Error(data.error || "configure returned success=false"));
        setTgConfiguring(false);
        setTgStatus({ type: "error", message: data.error || t("settings.failedSave") });
      }
    } catch (err) {
      if (err instanceof DOMException && err.name === "AbortError") {
        configureReject(err);
        return;
      }
      configureReject(err);
      setTgConfiguring(false);
      setTgStatus({ type: "error", message: `Failed: ${err instanceof Error ? err.message : err}` });
    } finally {
      if (!controller.signal.aborted) setTgSaving(false);
    }
  };

  return {
    tgToken,
    setTgToken,
    tgShowToken,
    setTgShowToken,
    tgSaving,
    setTgSaving,
    tgConfiguring,
    setTgConfiguring,
    tgStatus,
    setTgStatus,
    tgConfigured,
    setTgConfigured,
    tgReceiving,
    setTgReceiving,
    tgBotInfo,
    setTgBotInfo,
    tgReconfigure,
    setTgReconfigure,
    tgConfigurePromise,
    setTgConfigurePromise,
    tgSaveControllerRef,
    tgStreaming,
    setTgStreaming,
    tgStreamingPending,
    setTgStreamingPending,
    tgStreamingNotice,
    setTgStreamingNotice,
    tgApproved,
    setTgApproved,
    tgPending,
    setTgPending,
    tgPendingLoading,
    setTgPendingLoading,
    tgPairingCode,
    setTgPairingCode,
    tgApproving,
    setTgApproving,
    tgPairingStatus,
    setTgPairingStatus,
    refreshTelegramStatus,
    refreshPairing,
    toggleTelegramStreaming,
    loadPending,
    approvePairingCode,
    saveTelegram,
    giveUpSaving,
  };
}
