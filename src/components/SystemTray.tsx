"use client";

import { memo, useState, useEffect, useCallback, useRef } from "react";
import { useT } from "@/lib/i18n";
import { useSessionUser, useSettledSessionUser } from "@/lib/use-session-user";
import { isOrgMember } from "@/lib/org-mode";
import { announceSessionSwitch } from "@/lib/session-switch";
import CrabWaitMark from "./CrabWaitMark";
import { mainInsets } from "@/lib/desktop-screens";
import { useDeskScreens } from "@/lib/use-desk-screens";
import { useDesktopClock } from "@/lib/use-desktop-clock";
import DeskGlyph from "@/components/DeskGlyph";

const BRAND_ORANGE = "#fe6e00";

interface SystemTrayProps {
  isOpen: boolean;
  onClose: () => void;
}

type RebootState =
  | null
  | { phase: "waiting"; action: "restart" | "shutdown"; dots: number }
  | { phase: "reconnecting"; attempt: number; dots: number }
  | { phase: "restoring" }
  | { phase: "shutdown" };

/**
 * The power menu's time and date. Read from the desktop clock here, mounted
 * only while the menu is open, rather than handed down by the desktop — whose
 * every new minute used to re-render the whole desktop for these two lines and
 * the shelf's. The same ticker as the shelf's clock, so the two turn the
 * minute together (see use-desktop-clock.ts).
 */
function TrayClock() {
  const { time, date } = useDesktopClock();
  return (
    <div className="p-4 border-b border-white/10">
      <div className="text-2xl font-medium text-white">{time}</div>
      <div className="text-sm text-white/60">{date}</div>
    </div>
  );
}

function SystemTray({
  isOpen,
  onClose,
}: SystemTrayProps) {
  const { t } = useT();
  // Multi-user ClawBox OS: who is signed in. Every signed-in person gets the
  // owner's desktop, the power buttons included.
  const sessionUser = useSessionUser();
  const isOwner = sessionUser?.isOwner !== false;
  const showUser = !!sessionUser && (sessionUser.multiUser || !sessionUser.isOwner);
  // Restarting and shutting the box down is the owner's on an organisation box
  // (src/lib/org-mode.ts): a member of staff's tray keeps only "Switch user".
  const powerButtons = !isOrgMember(sessionUser);
  const [closing, setClosing] = useState(false);
  // Above the power button on the main monitor when the desktop is spread over several.
  const deskScreens = useDeskScreens();
  const mainIns = deskScreens ? mainInsets() : null;
  const [confirmAction, setConfirmAction] = useState<"shutdown" | "restart" | null>(null);
  const [internet, setInternet] = useState<{ online: boolean; latencyMs: number | null } | null>(null);
  // The box's network is the owner's on an organisation box (src/lib/org-mode.ts):
  // a member of staff's tray asks nothing about it, and draws no internet line.
  const viewer = useSettledSessionUser();
  useEffect(() => {
    if (!isOpen || viewer === undefined || isOrgMember(viewer)) return;
    let alive = true;
    const tick = async () => {
      try {
        const r = await fetch("/setup-api/network/internet", { signal: AbortSignal.timeout(4000) });
        if (!r.ok) throw new Error(`HTTP ${r.status}`);
        const d = await r.json();
        if (alive) setInternet({ online: !!d.online, latencyMs: d.latencyMs ?? null });
      } catch { if (alive) setInternet({ online: false, latencyMs: null }); }
    };
    void tick();
    const id = setInterval(tick, 15_000);
    return () => { alive = false; clearInterval(id); };
  }, [isOpen, viewer]);
  const [rebootState, setRebootState] = useState<RebootState>(null);
  const [powerError, setPowerError] = useState<string | null>(null);
  const pollRef = useRef<ReturnType<typeof setInterval> | null>(null);
  const dotsRef = useRef<ReturnType<typeof setInterval> | null>(null);
  const reconnectTimeoutRef = useRef<ReturnType<typeof setTimeout> | null>(null);

  useEffect(() => {
    if (isOpen) {
      setClosing(false);
      setConfirmAction(null);
      setPowerError(null);
    }
  }, [isOpen]);

  // Animate dots
  useEffect(() => {
    if (rebootState && rebootState.phase !== "restoring") {
      dotsRef.current = setInterval(() => {
        setRebootState(prev => {
          if (!prev || prev.phase === "restoring" || prev.phase === "shutdown") return prev;
          return { ...prev, dots: (prev.dots + 1) % 4 };
        });
      }, 500);
      return () => { if (dotsRef.current) clearInterval(dotsRef.current); };
    }
  }, [rebootState?.phase]);

  const startReconnecting = useCallback(() => {
    setRebootState({ phase: "reconnecting", attempt: 0, dots: 0 });

    let attempt = 0;
    pollRef.current = setInterval(async () => {
      attempt++;
      setRebootState(prev => {
        if (!prev || prev.phase !== "reconnecting") return prev;
        return { ...prev, attempt };
      });

      try {
        const res = await fetch("/setup-api/setup/status", { signal: AbortSignal.timeout(3000) });
        if (res.ok) {
          // Device is back online
          if (pollRef.current) clearInterval(pollRef.current);
          if (reconnectTimeoutRef.current) clearTimeout(reconnectTimeoutRef.current);
          reconnectTimeoutRef.current = null;
          setRebootState({ phase: "restoring" });
          setTimeout(() => {
            setRebootState(null);
            window.location.reload();
          }, 1500);
        }
      } catch {
        // Still offline, keep polling
      }
    }, 3000);

    reconnectTimeoutRef.current = setTimeout(() => {
      if (pollRef.current) clearInterval(pollRef.current);
      pollRef.current = null;
      setRebootState(null);
      setPowerError(t("tray.powerFailed"));
    }, 5 * 60 * 1000);

    return () => { if (pollRef.current) clearInterval(pollRef.current); };
  }, [t]);

  // Cleanup on unmount
  useEffect(() => {
    return () => {
      if (pollRef.current) clearInterval(pollRef.current);
      if (dotsRef.current) clearInterval(dotsRef.current);
      if (reconnectTimeoutRef.current) clearTimeout(reconnectTimeoutRef.current);
    };
  }, []);

  const handleClose = () => {
    if (rebootState) return;
    setClosing(true);
    setTimeout(() => {
      onClose();
      setClosing(false);
    }, 150);
  };

  const handlePower = async (action: "shutdown" | "restart") => {
    if (confirmAction !== action) {
      setConfirmAction(action);
      return;
    }

    // Show the waiting overlay
    setRebootState({ phase: "waiting", action, dots: 0 });
    setPowerError(null);

    try {
      const res = await fetch("/setup-api/system/power", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ action }),
      });
      if (!res.ok) {
        const data = await res.json().catch(() => ({}));
        throw new Error(typeof data.error === "string" ? data.error : `HTTP ${res.status}`);
      }
    } catch (err) {
      setRebootState(null);
      setConfirmAction(null);
      setPowerError(err instanceof Error && err.message ? err.message : t("tray.powerFailed"));
      return;
    }

    if (action === "restart") {
      // Wait for the device to go down, then start reconnecting
      setTimeout(() => startReconnecting(), 5000);
    } else {
      // Shutdown: show spinner briefly, then show powered-off screen
      setTimeout(() => setRebootState({ phase: "shutdown" }), 4000);
    }
  };

  // Full-screen reboot overlay
  if (rebootState) {
    const dots = (rebootState.phase === "waiting" || rebootState.phase === "reconnecting")
      ? ".".repeat(rebootState.dots)
      : "";

    return (
      <div className="main-screen-scrim fixed inset-0 z-[999999] flex items-center justify-center" style={{ background: rebootState.phase === "shutdown" ? "rgba(0, 0, 0, 0.99)" : "rgba(13, 17, 23, 1)" }}>
        <div className="flex flex-col items-center gap-6 max-w-md text-center px-6">
          {/* Icon */}
          {rebootState.phase === "restoring" ? (
            <div className="w-16 h-16 rounded-full flex items-center justify-center" style={{ backgroundColor: BRAND_ORANGE }}>
              <DeskGlyph><span className="material-symbols-rounded text-white" style={{ fontSize: 32 }}>check</span></DeskGlyph>
            </div>
          ) : rebootState.phase === "shutdown" ? (
            <div className="w-16 h-16 rounded-full flex items-center justify-center bg-white/10">
              <DeskGlyph><span className="material-symbols-rounded text-white/60" style={{ fontSize: 32 }}>power_settings_new</span></DeskGlyph>
            </div>
          ) : (
            /* The device's own wait mark, and the crab in it is an INLINE data
               URI. It was `next/image src="/clawbox-crab.png"`, which the
               browser resolves to a `/_next/image?url=…` request against the
               very server this screen exists because it is going down — so the
               one picture on the one screen that is guaranteed to be watched
               through an outage was a broken-image icon (seen on the box,
               2026-09-09). Exactly the defect ReconnectStage was fixed for,
               in the second place it lives. */
            <CrabWaitMark size={128} />
          )}

          {/* Status message */}
          {rebootState.phase === "waiting" && (
            <>
              <h2 className="text-xl font-semibold text-white">
                {rebootState.action === "shutdown" ? t("tray.shuttingDown") : t("tray.restarting")}{dots}
              </h2>
              <p className="text-sm text-white/50">
                {rebootState.action === "shutdown"
                  ? t("tray.shutdownMessage")
                  : t("tray.restartMessage")}
              </p>
            </>
          )}

          {rebootState.phase === "shutdown" && (
            <>
              <h2 className="text-xl font-semibold text-white">
                {t("tray.shutdownComplete")}
              </h2>
              <p className="text-sm text-white/50">
                {t("tray.devicePoweredOff")}
              </p>
              <div className="mt-2 px-4 py-3 rounded-lg bg-white/5 border border-white/10">
                <p className="text-sm text-white/70">
                  {t("tray.restartInstructions")}
                </p>
              </div>
            </>
          )}

          {rebootState.phase === "reconnecting" && (
            <>
              <h2 className="text-xl font-semibold text-white">
                {t("tray.reconnecting")}
              </h2>
              <p className="text-sm text-white/50">
                {t("tray.waitingOnline")}
              </p>
            </>
          )}

          {rebootState.phase === "restoring" && (
            <>
              <h2 className="text-xl font-semibold text-white">
                {t("tray.backOnline")}
              </h2>
              <p className="text-sm text-white/50">
                {t("tray.restoringSession")}
              </p>
            </>
          )}
        </div>
      </div>
    );
  }

  if (!isOpen && !closing) return null;

  return (
    <>
      {/* Backdrop */}
      <div
        className={`fixed inset-0 z-[10020] transition-opacity duration-150 ${
          closing ? "opacity-0" : "opacity-100"
        }`}
        style={{ background: "rgba(0, 0, 0, 0.2)" }}
        onClick={handleClose}
      />

      {/* Power menu panel — anchored above the power button (bottom-right) */}
      <div
        className={`fixed bottom-16 right-2 w-72 z-[10020] transition-all duration-150 ${
          closing
            ? "opacity-0 translate-y-2 scale-95"
            : "opacity-100 translate-y-0 scale-100"
        }`}
        data-testid="system-tray"
        style={{ transformOrigin: "bottom right", ...(mainIns ? { right: 8 + mainIns.right, bottom: 64 + mainIns.bottom } : {}) }}
      >
        <div
          data-desk-part="tray"
          className="rounded-xl overflow-hidden"
          style={{
            // No backdrop blur, and a fill that much more opaque — the
            // launcher's panel, for its reason (ChromeLauncher.tsx): 5% of a
            // blurred desktop cost a pass over everything beneath on every
            // frame the mascot moved; 2% of a sharp one is not seen.
            background: "rgba(17, 24, 39, 0.98)",
            border: "1px solid rgba(255, 255, 255, 0.1)",
          }}
        >
          {/* Date and time */}
          <TrayClock />

          {/* Internet status */}
          {internet && (
            <div className="px-4 py-2.5 border-b border-white/10 flex items-center gap-2">
              <span aria-hidden="true" className={`w-2 h-2 rounded-full ${internet.online ? "bg-green-400" : "bg-red-400"}`} />
              <span className="text-xs text-white/70">
                {internet.online ? t("tray.internet", { ms: internet.latencyMs ?? "?" }) : t("tray.noInternet")}
              </span>
            </div>
          )}

          {/* Who is signed in — only on a box with more than one user, so a
              single-user box's tray looks exactly as it always did. */}
          {showUser && sessionUser && (
            <div className="px-4 py-3 border-b border-white/10 flex items-center gap-3" data-testid="tray-session-user">
              <span
                aria-hidden="true"
                className="w-8 h-8 rounded-full flex items-center justify-center text-sm font-semibold text-white shrink-0"
                style={{ backgroundColor: isOwner ? `var(--q-person, ${BRAND_ORANGE})` : "var(--q-person, #6366f1)" }}
              >
                {sessionUser.username.charAt(0).toUpperCase()}
              </span>
              <div className="min-w-0 flex flex-col">
                <span className="text-[11px] text-white/50">{t("tray.signedInAs")}</span>
                <span className="text-sm text-white/90 font-medium truncate">
                  {sessionUser.username}
                  {isOwner && <span className="ml-2 text-[10px] uppercase tracking-wider text-[var(--coral-bright)]">{t("users.ownerBadge")}</span>}
                </span>
                {!isOwner && <span className="text-[11px] text-white/50 mt-0.5">{t("tray.nonOwnerHint")}</span>}
              </div>
            </div>
          )}

          {/* Bottom actions */}
          <div className="p-4 flex flex-col gap-2">
            {powerError && <p role="alert" className="text-xs text-red-400">{powerError}</p>}
            {powerButtons && (
            <div className="grid grid-cols-2 gap-2">
              <button
                onClick={() => handlePower("restart")}
                className={`flex items-center justify-center gap-2 h-10 rounded-lg transition-colors cursor-pointer ${
                  confirmAction === "restart" ? "bg-yellow-500/30 hover:bg-yellow-500/40" : "bg-white/10 hover:bg-white/15"
                }`}
              >
                <DeskGlyph><span className="material-symbols-rounded text-white/70 shrink-0" style={{ fontSize: 16 }}>restart_alt</span></DeskGlyph>
                <span className="text-sm text-white/80 whitespace-nowrap">{confirmAction === "restart" ? t("tray.confirm") : t("tray.restart")}</span>
              </button>
              <button
                onClick={() => handlePower("shutdown")}
                className={`flex items-center justify-center gap-2 h-10 rounded-lg transition-colors cursor-pointer ${
                  confirmAction === "shutdown" ? "bg-red-500/30 hover:bg-red-500/40" : "bg-white/10 hover:bg-white/15"
                }`}
              >
                <DeskGlyph><span className="material-symbols-rounded text-white/70 shrink-0" style={{ fontSize: 16 }}>power_settings_new</span></DeskGlyph>
                <span className="text-sm text-white/80 whitespace-nowrap">{confirmAction === "shutdown" ? t("tray.confirm") : t("tray.shutDown")}</span>
              </button>
            </div>
            )}
            <button
              onClick={async () => {
                await fetch("/login-api/logout", { method: "POST" }).catch(() => {});
                // The cookie is gone for every tab of this browser, so every
                // other open desktop, Terminal and app page is told to leave
                // the session with this one (TASK-1247). `replace`: Back must
                // not bring back a desktop whose session just ended.
                announceSessionSwitch("logout");
                window.location.replace("/login");
              }}
              className="flex items-center justify-center gap-2 h-10 rounded-lg transition-colors cursor-pointer bg-white/10 hover:bg-white/15 w-full"
            >
              <DeskGlyph><span className="material-symbols-rounded text-white/70 shrink-0" style={{ fontSize: 16 }}>{showUser ? "switch_account" : "lock"}</span></DeskGlyph>
              <span className="text-sm text-white/80">{showUser ? t("tray.switchUser") : t("tray.lock")}</span>
            </button>
          </div>
        </div>
      </div>
    </>
  );
}

// Memoized: the desktop hands it `isOpen` and a stable `onClose`, so its
// renders — and while the tray is closed it still runs its hooks — follow the
// tray's own state, not every render of the desktop.
export default memo(SystemTray);
