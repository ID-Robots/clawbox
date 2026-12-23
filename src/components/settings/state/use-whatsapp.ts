"use client";

import { useCallback, useEffect, useState } from "react";
import { settingsJobFetch } from "@/lib/settings-job-client";
import type { ChannelReads } from "./channels-type";
import { asksForChannel } from "../map";
import type { SettingsContext } from "./context";

/** Shape of GET /setup-api/whatsapp/status, normalised client-side. */
interface WhatsappStatus {
  supported: boolean;
  state?: "not_configured" | "enabled_not_paired" | "paired" | "unsupported";
  enabled?: boolean;
  paired?: boolean;
  mode?: "bot" | "self-chat" | null;
  allowedUsers?: string[];
  allowAllUsers?: boolean;
  /** null = the bridge directory was not found, which is not "bridge broken". */
  bridgeReady?: boolean | null;
  /**
   * Does the gateway's sender allowlist cover the paired account? Pairing and
   * authorization are separate gates upstream, and a box that clears the first
   * but not the second looks healthy while dropping every message.
   */
  authorized?: boolean;
  receiving?: boolean;
}

/** A PNG data URL that actually carries an image. Mirrors the server's guard. */
const WHATSAPP_QR_DATA_URL_RE = /^data:image\/png;base64,[A-Za-z0-9+/]+={0,2}$/;

/** Phases of GET /setup-api/whatsapp/pair. Mirrors WhatsappPairPhase server-side. */
type WhatsappPairPhase = "idle" | "preparing" | "starting" | "waiting" | "scanned" | "paired" | "error";

/** Shape of GET/POST /setup-api/whatsapp/pair, normalised client-side. */
interface WhatsappPairSnapshot {
  phase: WhatsappPairPhase;
  /** Raw Baileys payload (Hermes). Rendered as a QR; never shown as text. */
  qr: string | null;
  /** Pre-rendered PNG data URL (OpenClaw, whose plugin draws the code itself). */
  qrImage: string | null;
  /** Distinct QR payloads this session — proof the rotation is live. */
  qrCount: number;
  restarts: number;
  error: string | null;
  user: { id: string | null; name: string | null } | null;
}

/** WhatsApp: linking the phone, who may write, bot or self-chat. Moved as it was from SettingsApp (TASK-3907). */
export function useWhatsapp({ t, reads, page, channels }: SettingsContext & { channels: ChannelReads }) {
  const { claimChannelRead, markChannelSettled, unsettleChannel } = channels;
  /* ── WhatsApp ──
   *
   * The panel owns the whole channel now, pairing included: /whatsapp/pair
   * drives the same Baileys bridge `hermes whatsapp` drives and hands back the
   * raw QR payload, so the QR below is rendered from real pairing material
   * rather than instructions to go and find a terminal. */
  const [waStatus, setWaStatus] = useState<WhatsappStatus | null>(null);
  const [waNumber, setWaNumber] = useState("");
  const [waSaving, setWaSaving] = useState(false);
  const [waMsg, setWaMsg] = useState<{ type: "success" | "error"; message: string } | null>(null);

  const refreshWhatsapp = useCallback(async () => {
    const isCurrent = claimChannelRead("whatsapp");
    try {
      const r = await fetch("/setup-api/whatsapp/status", { cache: "no-store" });
      // keep the last known state rather than flashing "off"
      if (!isCurrent() || !r.ok) return;
      const d = await r.json();
      if (!isCurrent()) return;
      // `verified: false` is the gateway failing to be asked, dressed up as a
      // 200 — the route still has to answer `state: "not_configured"` because
      // the panel needs something to offer an action for. That is the 5xx above
      // wearing a different hat, so it is handled the same way and, crucially,
      // in the same PLACE: three readers each deciding what an unverified
      // answer means is how the hub came to say "Could not check" while the
      // pane one click later said "Not configured", with a Link-a-number button
      // under a phone that was paired. Absent means an older build that cannot
      // tell us either way — verified, so an upgrade never blanks every row.
      if (d?.verified === false) return;
      // Every field is defaulted: an older build (or a stubbed fetch) answering
      // `{}` must render as "no WhatsApp here", never as a half-populated panel.
      setWaStatus({
        supported: d?.supported === true,
        state: d?.state,
        enabled: d?.enabled === true,
        paired: d?.paired === true,
        mode: d?.mode ?? null,
        allowedUsers: Array.isArray(d?.allowedUsers) ? d.allowedUsers : [],
        allowAllUsers: d?.allowAllUsers === true,
        bridgeReady: d?.bridgeReady ?? null,
        authorized: d?.authorized === true,
        receiving: d?.receiving === true,
      });
    } catch {
      // transient — keep the previous state
    } finally {
      if (isCurrent()) markChannelSettled("whatsapp");
    }
  }, [markChannelSettled, claimChannelRead]);

  // Unsettle-then-read, as on the Telegram effect above.
  useEffect(() => {
    if (!reads || !asksForChannel(page, "whatsapp")) return;
    unsettleChannel("whatsapp");
    // eslint-disable-next-line react-hooks/set-state-in-effect -- the read this effect starts; moved as it was
    refreshWhatsapp();
  }, [reads, page, refreshWhatsapp, unsettleChannel]);

  const saveWhatsapp = useCallback(
    async (payload: { allowedUsers?: string[]; mode?: "bot" | "self-chat"; enabled?: boolean }) => {
      setWaSaving(true);
      setWaMsg(null);
      try {
        const res = await settingsJobFetch("/setup-api/whatsapp/configure", {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify(payload),
        });
        const data = await res.json().catch(() => ({}));
        if (!res.ok || !data.success) {
          setWaMsg({
            type: "error",
            message:
              data.error === "not_paired"
                ? t("settings.whatsappNotPairedError")
                : data.error || t("settings.failedSave"),
          });
          return false;
        }
        setWaMsg({
          type: "success",
          message:
            data.warning === "restart_pending"
              ? t("settings.whatsappSavedRestartPending")
              : data.warning === "no_allowed_users"
                ? t("settings.whatsappSavedNoUsers")
                : t("settings.whatsappSaved"),
        });
        await refreshWhatsapp();
        return true;
      } catch (err) {
        setWaMsg({
          type: "error",
          message: `${t("settings.failedSave")}: ${err instanceof Error ? err.message : err}`,
        });
        return false;
      } finally {
        setWaSaving(false);
      }
    },
    [refreshWhatsapp, t],
  );

  const addWhatsappNumber = useCallback(async () => {
    const raw = waNumber.trim();
    if (!raw) return;
    const current = waStatus?.allowedUsers ?? [];
    const ok = await saveWhatsapp({ allowedUsers: [...current, raw] });
    if (ok) setWaNumber("");
  }, [waNumber, waStatus, saveWhatsapp]);

  const removeWhatsappNumber = useCallback(
    async (number: string) => {
      const current = waStatus?.allowedUsers ?? [];
      await saveWhatsapp({ allowedUsers: current.filter((n) => n !== number) });
    },
    [waStatus, saveWhatsapp],
  );

  /* ── WhatsApp pairing ──
   *
   * The poll below is not a progress bar, it is the session's heartbeat: the
   * server keeps the bridge alive only while these GETs keep arriving, and
   * reaps it a minute after they stop. So the effect must run for every phase
   * that is not terminal — including "starting", which is where a session sits
   * during the seconds between a bridge restart and the next QR. */
  const [waPair, setWaPair] = useState<WhatsappPairSnapshot | null>(null);
  const [waPairBusy, setWaPairBusy] = useState(false);
  const [waAdvanced, setWaAdvanced] = useState(false);
  const [waUnpairConfirm, setWaUnpairConfirm] = useState(false);

  const readPairSnapshot = useCallback((d: unknown): WhatsappPairSnapshot => {
    const raw = (d ?? {}) as Record<string, unknown>;
    const phase = typeof raw.phase === "string" ? raw.phase : "idle";
    return {
      phase: (["idle", "preparing", "starting", "waiting", "scanned", "paired", "error"] as const).includes(
        phase as WhatsappPairPhase,
      )
        ? (phase as WhatsappPairPhase)
        : "idle",
      qr: typeof raw.qr === "string" && raw.qr.length > 0 ? raw.qr : null,
      // Prefix AND payload. `"data:image/png;base64,"` on its own is a valid
      // data URL for an empty image, and would render a blank square the owner
      // is invited to scan. Same rule as readQrDataUrl() server-side.
      qrImage: WHATSAPP_QR_DATA_URL_RE.test(String(raw.qrImage ?? "")) ? (raw.qrImage as string) : null,
      qrCount: typeof raw.qrCount === "number" ? raw.qrCount : 0,
      restarts: typeof raw.restarts === "number" ? raw.restarts : 0,
      error: typeof raw.error === "string" ? raw.error : null,
      user:
        raw.user && typeof raw.user === "object"
          ? {
              id: typeof (raw.user as { id?: unknown }).id === "string" ? ((raw.user as { id: string }).id) : null,
              name:
                typeof (raw.user as { name?: unknown }).name === "string"
                  ? ((raw.user as { name: string }).name)
                  : null,
            }
          : null,
    };
  }, []);

  const startWhatsappPairing = useCallback(
    async (force = false) => {
      setWaPairBusy(true);
      setWaMsg(null);
      // Show "preparing" the instant the click lands: on a box with no
      // node_modules the POST below does not return until npm has finished,
      // and a dead button for two minutes reads as a broken one.
      setWaPair({ phase: "preparing", qr: null, qrImage: null, qrCount: 0, restarts: 0, error: null, user: null });
      try {
        const res = await fetch("/setup-api/whatsapp/pair", {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ force }),
        });
        const data = await res.json().catch(() => ({}));
        if (!res.ok) {
          setWaPair({
            phase: "error",
            qr: null,
            qrImage: null,
            qrCount: 0,
            restarts: 0,
            error: typeof data?.error === "string" ? data.error : "start_failed",
            user: null,
          });
          return;
        }
        setWaPair(readPairSnapshot(data));
      } catch {
        setWaPair({ phase: "error", qr: null, qrImage: null, qrCount: 0, restarts: 0, error: "start_failed", user: null });
      } finally {
        setWaPairBusy(false);
      }
    },
    [readPairSnapshot],
  );

  const cancelWhatsappPairing = useCallback(async () => {
    setWaPairBusy(true);
    try {
      await fetch("/setup-api/whatsapp/pair", { method: "DELETE" });
    } catch {
      // The reaper collects the session anyway once the polls stop.
    } finally {
      setWaPair(null);
      setWaPairBusy(false);
    }
  }, []);

  const unpairWhatsappPhone = useCallback(async () => {
    setWaPairBusy(true);
    setWaMsg(null);
    try {
      const res = await settingsJobFetch("/setup-api/whatsapp/unpair", { method: "POST" });
      const data = await res.json().catch(() => ({}));
      if (!res.ok || !data.success) {
        setWaMsg({ type: "error", message: t("settings.whatsappUnpairFailed") });
        return;
      }
      setWaPair(null);
      setWaUnpairConfirm(false);
      setWaMsg({ type: "success", message: t("settings.whatsappUnpairDone") });
      await refreshWhatsapp();
    } catch {
      setWaMsg({ type: "error", message: t("settings.whatsappUnpairFailed") });
    } finally {
      setWaPairBusy(false);
    }
  }, [refreshWhatsapp, t]);

  /* Baileys reports the linked account as "<number>:<device>@s.whatsapp.net".
     Only the number half is meaningful to an owner, and it is the same digits
     the allowlist uses, so show that and drop the device suffix. */
  const waPairedNumber = (() => {
    const id = waPair?.user?.id;
    if (id) {
      const digits = id.split(/[:@]/)[0].replace(/\D/g, "");
      if (digits) return `+${digits}`;
    }
    return null;
  })();

  const waPairPhase = waPair?.phase ?? null;
  const waPairActive =
    waPairPhase === "preparing" || waPairPhase === "starting" || waPairPhase === "waiting" || waPairPhase === "scanned";

  /* Which section is actually on screen.
     `section` is the desktop sidebar selection; on mobile the rendered panel is
     `mobileSection`, and null there means the nav list, with no panel at all.
     The one-shot status fetches elsewhere in this file get away with
     `&& !isMobile` because an extra GET costs nothing. This is different: the
     pairing poll is a 2 s heartbeat that a live `node bridge.js` on the Jetson
     stays alive for, so "is the panel visible" has to be the real answer. With
     `!isMobile` the guard inverted on a phone — the interval never stopped and
     the DELETE never fired, so browsing away from WhatsApp left the server
     renewing lastPollAt forever and the reaper could never collect the bridge. */
  const whatsappVisible = page === "whatsapp";

  useEffect(() => {
    if (!waPairActive) return;
    if (!whatsappVisible) return;

    let cancelled = false;
    const id = setInterval(async () => {
      try {
        const res = await fetch("/setup-api/whatsapp/pair", { cache: "no-store" });
        if (!res.ok || cancelled) return;
        const snap = readPairSnapshot(await res.json());
        if (cancelled) return;
        setWaPair(snap);
        // The channel status behind the panel (enabled / paired / receiving)
        // only changes once, at the moment of success. Refresh it there rather
        // than polling two routes for five minutes.
        if (snap.phase === "paired") await refreshWhatsapp();
      } catch {
        // A dropped poll is not a failed pairing; the next tick re-reads.
      }
    }, 2_000);

    return () => {
      cancelled = true;
      clearInterval(id);
    };
  }, [waPairActive, whatsappVisible, readPairSnapshot, refreshWhatsapp]);

  /* Leaving the WhatsApp panel stops the heartbeat, and the server reaps the
     bridge a minute later. Tell it now instead, so a browsed-away session does
     not hold a Baileys socket open for that minute. */
  useEffect(() => {
    if (whatsappVisible) return;
    if (!waPairActive) return;
    void fetch("/setup-api/whatsapp/pair", { method: "DELETE" }).catch(() => {});
    // eslint-disable-next-line react-hooks/set-state-in-effect -- the read this effect starts; moved as it was
    setWaPair(null);
  }, [whatsappVisible, waPairActive]);

  return {
    waStatus,
    setWaStatus,
    waNumber,
    setWaNumber,
    waSaving,
    setWaSaving,
    waMsg,
    setWaMsg,
    refreshWhatsapp,
    saveWhatsapp,
    addWhatsappNumber,
    removeWhatsappNumber,
    waPair,
    setWaPair,
    waPairBusy,
    setWaPairBusy,
    waAdvanced,
    setWaAdvanced,
    waUnpairConfirm,
    setWaUnpairConfirm,
    readPairSnapshot,
    startWhatsappPairing,
    cancelWhatsappPairing,
    unpairWhatsappPhone,
    waPairedNumber,
    waPairPhase,
    waPairActive,
    whatsappVisible,
  };
}
