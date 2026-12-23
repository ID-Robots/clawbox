"use client";

import { useCallback, useEffect, useRef, useState } from "react";
import { QRCodeSVG } from "qrcode.react";
import StatusMessage from "@/components/StatusMessage";
import { useT } from "@/lib/i18n";
import { copyToClipboard } from "@/lib/clipboard";

interface TunnelInfo {
  installed: boolean;
  service: "active" | "inactive" | "failed" | "activating" | "unknown";
  url: string | null;
  /** `named` = the box's permanent hostname; `quick` = a *.trycloudflare.com URL. Absent on older servers. */
  mode?: "named" | "quick" | null;
  hostname?: string | null;
}

interface StatusResponse {
  tunnel: TunnelInfo;
  portalAddDeviceUrl: string;
  portalWeb: string;
}

const POLL_INTERVAL_MS = 2_000;

interface PairedDevice {
  id: string;
  username: string;
  name: string;
  pairedAt: string;
  lastSeen: string;
  /** The id of the code this phone used. */
  codeId?: string;
  /** Notifications on (TASK-3704). */
  push?: boolean;
  /** The phone asking. */
  current?: boolean;
}

/** The scope the push worker is registered under: no page of the app lives there, so it controls none. */
const PUSH_SCOPE = "/push-sw/";

/** Why notifications cannot work in this browser, or null when they can be asked for. */
function pushBlocker(): "insecure" | "homeScreen" | "unsupported" | "blocked" | null {
  if (typeof window === "undefined") return null;
  if (!window.isSecureContext) return "insecure";
  const ios = /iPhone|iPad|iPod/.test(navigator.userAgent) || (navigator.platform === "MacIntel" && navigator.maxTouchPoints > 1);
  const standalone = window.matchMedia?.("(display-mode: standalone)")?.matches === true || (navigator as { standalone?: boolean }).standalone === true;
  if (ios && !standalone) return "homeScreen";
  if (!("serviceWorker" in navigator) || !("PushManager" in window) || !("Notification" in window)) return "unsupported";
  if (Notification.permission === "denied") return "blocked";
  return null;
}

/** The push worker's registration once it is active: a push subscription needs an active worker. */
async function activePushRegistration(): Promise<ServiceWorkerRegistration> {
  const reg = await navigator.serviceWorker.register("/push-sw.js", { scope: PUSH_SCOPE });
  const worker = reg.active ? null : reg.installing ?? reg.waiting;
  if (worker) {
    await new Promise<void>((resolve) => {
      const timer = setTimeout(resolve, 10_000);
      const check = () => {
        if (worker.state !== "activated" && worker.state !== "redundant") return;
        clearTimeout(timer);
        worker.removeEventListener("statechange", check);
        resolve();
      };
      worker.addEventListener("statechange", check);
      check();
    });
  }
  return reg;
}

function base64urlToBytes(value: string): Uint8Array<ArrayBuffer> {
  const binary = atob(value.replace(/-/g, "+").replace(/_/g, "/").padEnd(Math.ceil(value.length / 4) * 4, "="));
  const bytes = new Uint8Array(new ArrayBuffer(binary.length));
  for (let i = 0; i < binary.length; i += 1) bytes[i] = binary.charCodeAt(i);
  return bytes;
}

/** The paired phones this person may see, or null when the box did not say. Sets no state. */
async function fetchPairedDevices(): Promise<PairedDevice[] | null> {
  try {
    const res = await fetch("/login-api/pair/devices", { cache: "no-store" });
    const data = res.ok ? await res.json() as { devices?: PairedDevice[] } : null;
    return Array.isArray(data?.devices) ? data.devices : null;
  } catch {
    return null;
  }
}

/**
 * "Pair a phone" (TASK-3703): a QR code of this box's Remote Access address
 * carrying a one-time sign-in code (src/app/login-api/pair), and the phones
 * paired so far with Revoke. No QR while Remote Access is off.
 */
function PairPhoneSection({ remoteOn, address, onStart, startLabel, startDisabled }: {
  remoteOn: boolean;
  /** The Remote Access address now: a code made for an earlier one is dropped. */
  address: string | null;
  /** Turn Remote Access on — null while it cannot be (not installed, starting). */
  onStart: (() => void) | null;
  startLabel: string;
  startDisabled: boolean;
}) {
  const { t } = useT();
  // `id`: the code's, which the device row of the phone that used it names, so
  // only THAT phone takes it off the screen. `expiresAt` is on this browser's
  // clock. Remote Access going off or changing its address (a quick tunnel
  // replaced by the box's named one) mounts a new section (the `key` below),
  // so a code never outlives the address it was made for — not even when
  // that address comes back.
  const [code, setCode] = useState<{ url: string; id: string; expiresAt: number } | null>(null);
  const [expired, setExpired] = useState(false);
  const [making, setMaking] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [devices, setDevices] = useState<PairedDevice[] | null>(null);
  // Notifications (TASK-3704) are the owner's alone. `pushKey`: the box's
  // public key, when this browser is one of the owner's paired phones — the
  // one that gets the switch. `pushOwner`: the owner, here or on a computer,
  // who sees each phone's on/off and can switch one off. `pushBlock`: why
  // this browser cannot have them, said under the switch. `pushDown`: the box
  // could not hand this paired phone its key (503).
  const [pushKey, setPushKey] = useState<string | null>(null);
  const [pushOwner, setPushOwner] = useState(false);
  const [pushDown, setPushDown] = useState(false);
  const [pushBlock, setPushBlock] = useState<ReturnType<typeof pushBlocker>>(null);
  const [pushBusy, setPushBusy] = useState(false);

  // A read's answer is shown unless a newer read's answer already was: one
  // sent earlier that answers later (the mount read, after the refresh below)
  // is the older list. A failed read sets nothing, so it never discards one.
  const listRead = useRef(0);
  const listApplied = useRef(0);
  const loadDevices = useCallback(async (): Promise<PairedDevice[] | null> => {
    const read = ++listRead.current;
    const list = await fetchPairedDevices();
    // null: the list stays as it was
    if (list && read > listApplied.current) { listApplied.current = read; setDevices(list); }
    return list;
  }, []);

  // The list once on mount; the update waits on the request's own promise.
  useEffect(() => {
    let live = true;
    const read = ++listRead.current;
    void fetchPairedDevices().then((list) => {
      if (live && list && read > listApplied.current) { listApplied.current = read; setDevices(list); }
    });
    return () => { live = false; };
  }, []);

  // Whose notifications this browser may switch, once on mount. 401/403: not
  // the owner. Any other answer is the owner's — 409 in a browser that is no
  // paired phone, 404 for a row gone meanwhile, 503 for a box without keys —
  // who still sees the other phones' on/off; only a key gets the switch. The
  // list is read again after that answer: one read before a key reset (which
  // drops every phone's subscription) would keep a dropped row's switch on.
  useEffect(() => {
    let live = true;
    void (async () => {
      const res = await fetch("/login-api/pair/push", { cache: "no-store" });
      const data = res.ok ? await res.json() as { publicKey?: unknown } : null;
      if (!live || res.status === 401 || res.status === 403) return;
      setPushOwner(true);
      void loadDevices();
      if (res.status === 503) setPushDown(true);
      if (typeof data?.publicKey !== "string") return;
      setPushKey(data.publicKey);
      setPushBlock(pushBlocker());
    })().catch(() => undefined);
    return () => { live = false; };
  }, [loadDevices]);

  const pushBlockText = (block: NonNullable<ReturnType<typeof pushBlocker>>) =>
    block === "insecure" ? t("remoteControl.pair.pushInsecure")
      : block === "homeScreen" ? t("remoteControl.pair.pushHomeScreen")
        : block === "blocked" ? t("remoteControl.pair.pushBlocked")
          : t("remoteControl.pair.pushUnsupported");

  // On: the permission is asked inside the tap, before anything else is
  // awaited (iOS asks only then); then the push worker, the subscription
  // with the box's key, and the box told. Nothing is sent before this.
  const switchPushOn = async () => {
    setError(null);
    const block = pushBlocker();
    setPushBlock(block);
    if (block || !pushKey) return;
    setPushBusy(true);
    try {
      const permission = await Notification.requestPermission();
      if (permission !== "granted") {
        if (permission === "denied") setPushBlock("blocked");
        return;
      }
      // The box's key now, before any subscription goes: a page that read it
      // before a key reset must not drop this phone's working subscription
      // for one the box refuses. A changed key is taken, with the list again
      // (a reset dropped every phone's subscription).
      let key = pushKey;
      const keyNow = async () => {
        const now = await fetch("/login-api/pair/push", { cache: "no-store" });
        const data = now.ok ? await now.json() as { publicKey?: unknown } : null;
        if (typeof data?.publicKey !== "string") throw new Error();
        if (data.publicKey !== key) { setPushKey(data.publicKey); void loadDevices(); }
        return data.publicKey;
      };
      key = await keyNow();
      const reg = await activePushRegistration();
      for (let retried = false; ; retried = true) {
        // One made with another key cannot be reused: start from none.
        await (await reg.pushManager.getSubscription())?.unsubscribe();
        const sub = await reg.pushManager.subscribe({ userVisibleOnly: true, applicationServerKey: base64urlToBytes(key) });
        // With the key it was made with: one the box no longer has (a key reset
        // since the read above) is refused (409 stale_key).
        const res = await fetch("/login-api/pair/push", {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({ ...sub.toJSON(), publicKey: key }),
        });
        if (res.ok) break;
        await sub.unsubscribe().catch(() => false);
        const stale = res.status === 409 && (await res.json().catch(() => null) as { code?: unknown } | null)?.code === "stale_key";
        if (!stale || retried) throw new Error();
        // The key is read again and the panel takes it; once more only if it changed.
        const used = key;
        key = await keyNow();
        if (key === used) throw new Error();
      }
      await loadDevices();
    } catch {
      setError(t("remoteControl.pair.pushFailed"));
    } finally {
      setPushBusy(false);
    }
  };

  // Off: this phone's subscription goes (`own`), and the box forgets it.
  const switchPushOff = async (id: string, own: boolean) => {
    setError(null);
    setPushBusy(true);
    try {
      if (own && "serviceWorker" in navigator) {
        const reg = await navigator.serviceWorker.getRegistration(PUSH_SCOPE).catch(() => undefined);
        await (await reg?.pushManager.getSubscription())?.unsubscribe().catch(() => false);
      }
      const res = await fetch(own ? "/login-api/pair/push" : `/login-api/pair/push?id=${encodeURIComponent(id)}`, { method: "DELETE" });
      if (!res.ok) throw new Error();
    } catch {
      setError(t("remoteControl.pair.pushFailed"));
    } finally {
      setPushBusy(false);
    }
    await loadDevices();
  };

  // While a code is on screen: it runs out on time, and a phone that used it
  // shows up in the list (which spends it, so the QR goes).
  useEffect(() => {
    if (!code) return;
    const timer = setTimeout(() => setExpired(true), Math.max(0, code.expiresAt - Date.now()));
    const poll = setInterval(async () => {
      const now = await loadDevices();
      // Only this code: a poll still in flight when a newer one was made must not take that one.
      if (now?.some((d) => d.codeId === code.id)) setCode((c) => (c?.id === code.id ? null : c));
    }, 4_000);
    return () => { clearTimeout(timer); clearInterval(poll); };
  }, [code, loadDevices]);

  // A code still being made when Remote Access goes off or its address
  // changes would point nowhere too: `epoch` tells makeCode to drop it.
  // Bumped on the way out of each value (a change, or unmount), never by the
  // first run: a code asked for before that run is still a good one.
  const epoch = useRef(0);
  useEffect(() => {
    const counter = epoch;
    return () => { counter.current += 1; };
  }, [remoteOn, address]);

  const makeCode = async () => {
    const started = epoch.current;
    setMaking(true);
    setError(null);
    try {
      const res = await fetch("/login-api/pair", { method: "POST" });
      const data = await res.json().catch(() => null) as { url?: unknown; id?: unknown; expiresAt?: unknown } | null;
      if (!res.ok || typeof data?.url !== "string" || typeof data.id !== "string" || typeof data.expiresAt !== "number") {
        setError(res.status === 429 ? t("remoteControl.pair.rateLimited") : t("remoteControl.pair.failed"));
        return;
      }
      // The box's deadline, moved onto this browser's clock by the box's own
      // time in the Date header: the two clocks need not agree.
      const boxNow = Date.parse(res.headers.get("date") ?? "");
      const skew = Number.isFinite(boxNow) ? Date.now() - boxNow : 0;
      await loadDevices();
      if (epoch.current !== started) return;
      setExpired(false);
      setCode({ url: data.url, id: data.id, expiresAt: data.expiresAt + skew });
    } catch {
      setError(t("remoteControl.pair.failed"));
    } finally {
      setMaking(false);
    }
  };

  const revoke = async (id: string) => {
    setError(null);
    try {
      const res = await fetch(`/login-api/pair/devices?id=${encodeURIComponent(id)}`, { method: "DELETE" });
      if (!res.ok) throw new Error();
    } catch {
      setError(t("remoteControl.pair.revokeFailed"));
    }
    await loadDevices();
  };

  const when = (iso: string) => {
    const ms = Date.parse(iso);
    return Number.isFinite(ms) ? new Date(ms).toLocaleString() : "—";
  };

  return (
    <div data-testid="pair-phone" className="rounded-2xl border border-[var(--border-subtle)] bg-[var(--surface-card)] p-5 space-y-4">
      <div className="flex items-start gap-4">
        <div className="w-10 h-10 rounded-full bg-white/5 flex items-center justify-center shrink-0">
          <span className="material-symbols-rounded text-[var(--text-muted)]" style={{ fontSize: 22 }} aria-hidden="true">qr_code_2</span>
        </div>
        <div className="flex-1 min-w-0">
          <div className="text-sm font-medium text-[var(--text-primary)] mb-0.5">{t("remoteControl.pair.title")}</div>
          <div className="text-xs text-[var(--text-muted)]">{remoteOn ? t("remoteControl.pair.desc") : t("remoteControl.pair.offDesc")}</div>
        </div>
      </div>

      {error && <StatusMessage type="error" message={error} />}

      {!remoteOn && onStart && (
        <button
          type="button"
          onClick={onStart}
          disabled={startDisabled}
          className="w-full px-4 py-2.5 bg-[var(--coral-bright)] hover:bg-orange-500 disabled:bg-white/10 disabled:text-[var(--text-muted)] disabled:cursor-not-allowed text-white font-semibold rounded-lg transition-colors border-none cursor-pointer text-sm"
        >
          {startLabel}
        </button>
      )}

      {remoteOn && code && !expired && (
        <div className="flex flex-col items-center gap-2">
          <div className="rounded-xl bg-white p-3" data-testid="pair-phone-qr">
            <QRCodeSVG value={code.url} size={200} level="M" bgColor="#ffffff" fgColor="#000000" />
          </div>
          <p className="text-xs text-[var(--text-muted)] m-0 text-center">{t("remoteControl.pair.codeHint")}</p>
        </div>
      )}
      {remoteOn && code && expired && (
        <p className="text-xs text-[var(--text-muted)] m-0">{t("remoteControl.pair.expired")}</p>
      )}
      {remoteOn && (!code || expired) && (
        <button
          type="button"
          onClick={makeCode}
          disabled={making}
          className="w-full px-4 py-2.5 bg-[var(--coral-bright)]/15 hover:bg-[var(--coral-bright)]/25 border border-[var(--coral-bright)]/40 rounded-lg text-sm font-semibold text-[var(--coral-bright)] cursor-pointer disabled:opacity-50"
        >
          {code ? t("remoteControl.pair.newCode") : t("remoteControl.pair.show")}
        </button>
      )}

      <div>
        <div className="text-[10px] uppercase tracking-widest font-semibold text-[var(--text-muted)] mb-2">{t("remoteControl.pair.devicesTitle")}</div>
        {devices && devices.length === 0 && (
          <p className="text-xs text-[var(--text-muted)] m-0">{t("remoteControl.pair.noDevices")}</p>
        )}
        {devices && devices.length > 0 && (
          <ul className="list-none m-0 p-0 space-y-2" data-testid="paired-devices">
            {devices.map((d) => (
              <li key={d.id} className="flex items-center gap-3 rounded-lg bg-black/20 border border-white/[0.06] px-3 py-2">
                <span className="material-symbols-rounded text-[var(--text-muted)]" style={{ fontSize: 18 }} aria-hidden="true">smartphone</span>
                <div className="flex-1 min-w-0">
                  <div className="text-sm text-[var(--text-primary)] truncate">
                    {d.name || t("remoteControl.pair.unknownDevice")}
                    <span className="text-[var(--text-muted)]"> · {d.username}</span>
                  </div>
                  <div className="text-[11px] text-[var(--text-muted)]">
                    {t("remoteControl.pair.pairedAt", { date: when(d.pairedAt) })} · {t("remoteControl.pair.lastSeen", { date: when(d.lastSeen) })}
                  </div>
                  {d.current && pushKey !== null ? (
                    <div className="mt-2 space-y-1">
                      <div className="flex items-center justify-between gap-3">
                        <span className="text-xs text-[var(--text-secondary)]">{t("remoteControl.pair.pushLabel")}</span>
                        <button
                          type="button"
                          role="switch"
                          aria-checked={d.push === true}
                          aria-label={t("remoteControl.pair.pushLabel")}
                          disabled={pushBusy}
                          onClick={() => (d.push ? switchPushOff(d.id, true) : switchPushOn())}
                          className={`relative inline-flex items-center w-10 h-5 rounded-full transition-colors cursor-pointer border-none shrink-0 disabled:opacity-50 ${d.push ? "bg-orange-500" : "bg-white/15"}`}
                        >
                          <span
                            className="absolute w-4 h-4 rounded-full bg-white shadow-md transition-transform duration-200"
                            style={{ left: 2, transform: d.push ? "translateX(18px)" : "translateX(0)" }}
                          />
                        </button>
                      </div>
                      {!d.push && pushBlock && (
                        <p className="text-[11px] text-[var(--text-muted)] m-0" data-testid="push-blocked">{pushBlockText(pushBlock)}</p>
                      )}
                    </div>
                  ) : pushOwner && (
                    <div className="mt-1 flex items-center gap-2 text-[11px] text-[var(--text-muted)]">
                      <span>{d.push ? t("remoteControl.pair.pushOn") : t("remoteControl.pair.pushOff")}</span>
                      {d.push && (
                        <button
                          type="button"
                          onClick={() => switchPushOff(d.id, false)}
                          disabled={pushBusy}
                          className="px-2 py-0.5 bg-white/[0.04] hover:bg-white/[0.08] rounded text-[11px] text-[var(--text-secondary)] border-none cursor-pointer disabled:opacity-50"
                        >
                          {t("remoteControl.pair.pushTurnOff")}
                        </button>
                      )}
                    </div>
                  )}
                  {d.current && pushKey === null && pushDown && (
                    <p className="mt-1 text-[11px] text-[var(--text-muted)] m-0" data-testid="push-unavailable">{t("remoteControl.pair.pushFailed")}</p>
                  )}
                </div>
                <button
                  type="button"
                  onClick={() => revoke(d.id)}
                  className="shrink-0 px-3 py-1.5 bg-white/[0.04] hover:bg-red-500/15 hover:text-red-300 rounded-lg text-xs text-[var(--text-secondary)] border-none cursor-pointer"
                >
                  {t("remoteControl.pair.revoke")}
                </button>
              </li>
            ))}
          </ul>
        )}
      </div>
    </div>
  );
}

export default function RemoteControlPanel() {
  const { t } = useT();
  const [status, setStatus] = useState<StatusResponse | null>(null);
  // `false` means the latest status request was unreadable, not that the
  // tunnel is absent. Keep it separate from the last good payload so a stale
  // `installed: false` cannot turn a connectivity error into an install offer.
  const [statusReadable, setStatusReadable] = useState(false);
  const [loading, setLoading] = useState(true);
  const [action, setAction] = useState<"idle" | "starting" | "stopping" | "regenerating">("idle");
  const [statusError, setStatusError] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  // A start/stop that WORKED but could not be recorded for the next boot.
  // Not an error — the unit is in the state the owner asked for — but the
  // owner has to know a reboot will undo it, which a silent `{success:true}`
  // never told them.
  const [bootWarning, setBootWarning] = useState<string | null>(null);
  const [copied, setCopied] = useState(false);
  // Inline autoinstall — replaces the old "run sudo bash install.sh ..."
  // warning text with a one-click button. Posts to the generic install
  // runner which spawns clawbox-root-update@cloudflared_install.service.
  // The handler itself is defined further down — after `fetchStatus` is
  // declared — so its useCallback dependency array doesn't hit the TDZ.
  const [installState, setInstallState] = useState<"idle" | "installing" | "failed">("idle");
  const [installError, setInstallError] = useState<string | null>(null);

  const fetchStatus = useCallback(async (): Promise<StatusResponse | null> => {
    try {
      const res = await fetch("/setup-api/portal/status", { cache: "no-store" });
      if (!res.ok) throw new Error(`Status ${res.status}`);
      const data = await res.json() as StatusResponse | null;
      if (!data?.tunnel || typeof data.tunnel.installed !== "boolean") {
        throw new Error(t("remoteControl.loadFailed"));
      }
      setStatus(data);
      setStatusReadable(true);
      setStatusError(null);
      return data;
    } catch (err) {
      setStatusReadable(false);
      setStatusError(err instanceof Error ? err.message : t("remoteControl.loadFailed"));
      return null;
    }
  }, [t]);

  const readErrorMessage = useCallback(async (res: Response, fallback: string) => {
    const body = (await res.text()).trim();
    if (!body) return fallback;
    try {
      const data = JSON.parse(body) as { error?: string; message?: string };
      if (typeof data.error === "string" && data.error.trim()) return data.error;
      if (typeof data.message === "string" && data.message.trim()) return data.message;
    } catch {
      if (!body.startsWith("<")) return body;
    }
    return fallback;
  }, []);

  /** Carry a 200's `warning` (a failed enable/disable) into the panel. */
  const readBootWarning = useCallback(async (res: Response) => {
    const data = await res.json().catch(() => null) as { warning?: unknown } | null;
    setBootWarning(typeof data?.warning === "string" && data.warning.trim() ? data.warning : null);
  }, []);

  useEffect(() => {
    let alive = true;
    let timer: ReturnType<typeof setTimeout> | null = null;

    // Continuous loop: always reschedule, just adjust cadence by current
    // state. 2 s while the tunnel is mid-startup (active/activating with
    // no URL yet), 15 s otherwise (URL is showing, OR the tunnel is in a
    // terminal non-running state where nothing will change without user
    // action). The previous version exited polling whenever the service
    // wasn't already active — so if you opened Remote Access *before*
    // clicking Start, the loop stopped, then clicking Start transitioned
    // the service to active+no-URL without re-arming polling, and the
    // URL never appeared in the UI until manual page reload.
    const loop = async () => {
      const s = await fetchStatus();
      if (!alive) return;
      setLoading(false);
      const svc = s?.tunnel.service;
      const stillNegotiating = !s?.tunnel.url && (svc === "active" || svc === "activating");
      timer = setTimeout(loop, stillNegotiating ? POLL_INTERVAL_MS : 15_000);
    };
    loop();
    return () => { alive = false; if (timer) clearTimeout(timer); };
  }, [fetchStatus]);

  const handleStart = async () => {
    setAction("starting");
    setError(null);
    setBootWarning(null);
    try {
      const res = await fetch("/setup-api/portal/start", { method: "POST" });
      if (!res.ok) {
        throw new Error(await readErrorMessage(res, t("remoteControl.startFailed")));
      }
      await readBootWarning(res);
      await fetchStatus();
    } catch (err) {
      setError(err instanceof Error ? err.message : t("remoteControl.startFailed"));
    } finally {
      setAction("idle");
    }
  };

  // Restart cloudflared so it negotiates a fresh *.trycloudflare.com host. The
  // device-side heartbeat hook then auto-pushes the new URL to the portal on
  // the next status poll, so the user never has to copy/paste again.
  const handleRegenerate = async () => {
    setAction("regenerating");
    setError(null);
    setBootWarning(null);
    // Optimistically clear the URL so the UI flips to the "negotiating" state
    // without waiting for the next poll to observe it.
    setStatus(prev => prev ? { ...prev, tunnel: { ...prev.tunnel, url: null } } : prev);
    try {
      const res = await fetch("/setup-api/portal/start", { method: "POST" });
      if (!res.ok) {
        throw new Error(await readErrorMessage(res, t("remoteControl.startFailed")));
      }
      await readBootWarning(res);
      await fetchStatus();
    } catch (err) {
      setError(err instanceof Error ? err.message : t("remoteControl.startFailed"));
    } finally {
      setAction("idle");
    }
  };

  const handleStop = async () => {
    setAction("stopping");
    setError(null);
    setBootWarning(null);
    try {
      const res = await fetch("/setup-api/portal/stop", { method: "POST" });
      if (!res.ok) {
        throw new Error(await readErrorMessage(res, t("remoteControl.stopFailed")));
      }
      await readBootWarning(res);
      await fetchStatus();
    } catch (err) {
      setError(err instanceof Error ? err.message : t("remoteControl.stopFailed"));
    } finally {
      setAction("idle");
    }
  };

  const handleInstallTunnel = useCallback(async () => {
    setInstallError(null);
    setInstallState("installing");
    try {
      const res = await fetch("/setup-api/install/run-step", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ step: "cloudflared_install" }),
      });
      const data = await res.json().catch(() => ({}));
      if (!res.ok || !data.ok) {
        setInstallError(data?.error || `cloudflared_install failed (HTTP ${res.status})`);
        setInstallState("failed");
        return;
      }
      // Cloudflared is just a binary install — no reboot needed. Refresh
      // status so the UI flips out of the "not installed" branch as soon
      // as portal/status sees the new binary.
      setInstallState("idle");
      await fetchStatus();
    } catch (err) {
      setInstallError(err instanceof Error ? err.message : "Install request failed");
      setInstallState("failed");
    }
  }, [fetchStatus]);

  const copyUrl = async () => {
    if (!status?.tunnel.url) return;
    // Use the shared helper — it tries `navigator.clipboard.writeText`
    // first (only works on https/localhost), then falls back to the
    // legacy textarea + execCommand path that *does* work on plain
    // http origins like http://clawbox.local. Without the fallback the
    // device's own LAN URL would always show "browser blocked clipboard
    // access" because the secure-context check rejects the modern API.
    const ok = await copyToClipboard(status.tunnel.url);
    if (ok) {
      setCopied(true);
      setTimeout(() => setCopied(false), 2000);
    } else {
      setError(t("remoteControl.copyFailed"));
    }
  };

  if (loading && !status) {
    return (
      <div className="max-w-xl">
        <div className="rounded-2xl border border-[var(--border-subtle)] bg-[var(--surface-card)] p-5 animate-pulse">
          <div className="h-4 w-40 rounded bg-white/[0.08] mb-3" />
          <div className="h-3 w-64 rounded bg-white/[0.06]" />
        </div>
      </div>
    );
  }

  const tunnelInstalled = status?.tunnel.installed ?? false;
  const svc = status?.tunnel.service ?? "unknown";
  const url = status?.tunnel.url ?? null;
  // The named tunnel's address never changes, so there is nothing to
  // regenerate and the label says what the owner is looking at.
  const named = status?.tunnel.mode === "named";
  const isRunning = svc === "active" && !!url;
  const isStarting = (svc === "active" || svc === "activating") && !url;
  const busy = action !== "idle";

  const journalCmd = "journalctl -u clawbox-tunnel";

  return (
    <div className="max-w-xl space-y-5">
      <div>
        <h3 className="text-lg font-semibold text-[var(--text-primary)] mb-1">{t("remoteControl.title")}</h3>
        <p className="text-sm text-[var(--text-muted)]">{t("remoteControl.subtitle")}</p>
      </div>

      {statusError && <StatusMessage type="error" message={statusError} />}
      {error && <StatusMessage type="error" message={error} />}
      {bootWarning && <StatusMessage type="info" message={bootWarning} />}

      {statusReadable && !tunnelInstalled && (
        <div className="rounded-2xl border border-[var(--border-subtle)] bg-[var(--surface-card)] p-5">
          <div className="flex items-start gap-4 mb-4">
            <div className="w-10 h-10 rounded-full bg-white/5 flex items-center justify-center shrink-0">
              <span className="material-symbols-rounded text-[var(--text-muted)]" style={{ fontSize: 22 }} aria-hidden="true">download</span>
            </div>
            <div className="flex-1">
              <div className="text-sm font-medium text-[var(--text-primary)] mb-0.5">{t("remoteControl.tunnelNotInstalled")}</div>
              <div className="text-xs text-[var(--text-muted)]">{t("remoteControl.tunnelInstallDesc")}</div>
            </div>
          </div>
          {installError && (
            <p
              role="alert"
              aria-atomic="true"
              className="text-xs text-red-400/80 mb-3 whitespace-pre-wrap"
            >
              {installError}
            </p>
          )}
          <button
            type="button"
            onClick={handleInstallTunnel}
            disabled={installState === "installing"}
            className="w-full inline-flex items-center justify-center gap-2 px-4 py-2 btn-gradient rounded-lg text-sm text-white transition-colors cursor-pointer disabled:opacity-50"
          >
            {installState === "installing" ? (
              <>
                <span className="material-symbols-rounded animate-spin" style={{ fontSize: 16 }}>progress_activity</span>
                {t("remoteControl.tunnelInstalling")}
              </>
            ) : (
              <>
                <span className="material-symbols-rounded" style={{ fontSize: 16 }}>download</span>
                {t("remoteControl.tunnelInstallButton")}
              </>
            )}
          </button>
        </div>
      )}

      {/* Not started */}
      {tunnelInstalled && svc !== "active" && svc !== "activating" && (
        <div className="rounded-2xl border border-[var(--border-subtle)] bg-[var(--surface-card)] p-5">
          <div className="flex items-start gap-4 mb-5">
            <div className="w-10 h-10 rounded-full bg-white/5 flex items-center justify-center shrink-0">
              <span className="material-symbols-rounded text-[var(--text-muted)]" style={{ fontSize: 22 }} aria-hidden="true">cloud_off</span>
            </div>
            <div className="flex-1">
              <div className="text-sm font-medium text-[var(--text-primary)] mb-0.5">{t("remoteControl.offTitle")}</div>
              <div className="text-xs text-[var(--text-muted)]">{t("remoteControl.offDesc")}</div>
            </div>
          </div>
          <button
            onClick={handleStart}
            disabled={busy}
            className="w-full px-4 py-3 bg-[var(--coral-bright)] hover:bg-orange-500 disabled:bg-white/10 disabled:text-[var(--text-muted)] disabled:cursor-not-allowed text-white font-semibold rounded-lg transition-colors border-none cursor-pointer flex items-center justify-center gap-2"
          >
            <span className="material-symbols-rounded" style={{ fontSize: 18 }} aria-hidden="true">play_arrow</span>
            {action === "starting" ? t("remoteControl.starting") : t("remoteControl.start")}
          </button>
        </div>
      )}

      {/* Starting */}
      {tunnelInstalled && isStarting && (
        <div className="rounded-2xl border border-[var(--coral-bright)]/40 bg-[var(--surface-card)] p-5 text-center">
          <div className="inline-flex items-center gap-3 text-sm text-[var(--text-secondary)]">
            <span className="w-4 h-4 border-2 border-[var(--coral-bright)] border-t-transparent rounded-full animate-spin" aria-hidden="true" />
            {t("remoteControl.negotiating")}
          </div>
          <div className="text-xs text-[var(--text-muted)] mt-2">{t("remoteControl.negotiatingHint")}</div>
          <button
            onClick={handleStop}
            disabled={busy}
            className="mt-4 text-xs text-[var(--text-muted)] hover:text-red-300 bg-transparent border-none cursor-pointer underline underline-offset-2"
          >
            {action === "stopping" ? t("remoteControl.stopping") : t("remoteControl.cancel")}
          </button>
        </div>
      )}

      {/* Running */}
      {isRunning && (
        <>
          <div className="rounded-2xl border border-green-500/30 bg-green-500/[0.06] p-5">
            <div className="flex items-start gap-4 mb-4">
              <div className="w-10 h-10 rounded-full bg-green-500/15 flex items-center justify-center shrink-0">
                <span className="material-symbols-rounded text-green-400" style={{ fontSize: 22 }} aria-hidden="true">cloud_done</span>
              </div>
              <div className="flex-1 min-w-0">
                <div className="text-sm font-medium text-[var(--text-primary)] mb-0.5">{t("remoteControl.onlineTitle")}</div>
                <div className="flex items-center gap-1.5 mt-1">
                  <span aria-hidden="true" className="w-1.5 h-1.5 rounded-full bg-green-400 animate-pulse" />
                  <span className="text-xs text-[var(--text-muted)]">{t("remoteControl.onlineDesc")}</span>
                </div>
              </div>
            </div>

            {/* The URL is READ, not typed: a one-line <input> clipped a
                trycloudflare hostname mid-glyph — no ellipsis, no scrollbar,
                nothing to say the rest existed — so an owner reading it off
                the screen copied a URL that was never the whole one. Static
                text wraps instead: `break-all` lets a hostname with no spaces
                break at any character, `select-all` keeps the old input's
                click-selects-everything, and the row aligns to the top so the
                button stays put beside two or three lines of URL. */}
            <div
              id="tunnel-url-label"
              className="block text-[10px] uppercase tracking-widest font-semibold text-[var(--text-muted)] mb-2"
            >
              {named ? t("remoteControl.namedUrlLabel") : t("remoteControl.tunnelUrlLabel")}
            </div>
            <div className="flex items-start gap-2 mb-3">
              <p
                data-testid="remote-control-tunnel-url"
                aria-labelledby="tunnel-url-label"
                className="flex-1 min-w-0 my-0 bg-black/40 border border-white/[0.08] rounded-lg px-3 py-2.5 text-sm font-mono text-[var(--text-primary)] break-all select-all"
              >
                {url}
              </p>
              <button
                onClick={copyUrl}
                className="shrink-0 px-3 py-2.5 bg-white/[0.04] hover:bg-white/[0.08] rounded-lg text-sm text-[var(--text-secondary)] hover:text-[var(--text-primary)] border-none cursor-pointer flex items-center gap-1.5 transition-colors"
                aria-label={t("remoteControl.copy")}
              >
                <span className="material-symbols-rounded" style={{ fontSize: 16 }} aria-hidden="true">
                  {copied ? "check" : "content_copy"}
                </span>
                {copied ? t("remoteControl.copied") : t("remoteControl.copy")}
              </button>
            </div>
            {named && (
              <p data-testid="remote-control-named-desc" className="text-xs text-[var(--text-muted)] mt-0 mb-3">
                {t("remoteControl.namedUrlDesc")}
              </p>
            )}

            {/* Two columns only when a column is wide enough for its label.
                `sm:grid-cols-2` split on the VIEWPORT, so inside the 576px
                settings column each cell measured 263px — enough for
                "Regenerate Tunnel URL" and not for "Add device for quick
                access", which wrapped to three lines beside a one-line
                neighbour stretched to match it. 18rem is that label plus its
                two icons and the cell's own padding; below it the pair stacks
                full-width and both read on one line. The `min(...,100%)` is
                what keeps a phone narrower than 18rem from being handed a
                column wider than itself. */}
            <div className="grid grid-cols-[repeat(auto-fit,minmax(min(18rem,100%),1fr))] gap-2">
              <a
                href={`${status?.portalWeb ?? "https://clawbox.com"}/portal/devices`}
                target="_blank"
                rel="noopener noreferrer"
                className="flex items-center justify-center gap-2 px-4 py-2.5 bg-[var(--coral-bright)]/15 hover:bg-[var(--coral-bright)]/25 border border-[var(--coral-bright)]/40 rounded-lg text-sm font-semibold text-[var(--coral-bright)] hover:text-orange-200 transition-colors no-underline"
              >
                <span className="material-symbols-rounded" style={{ fontSize: 16 }} aria-hidden="true">devices</span>
                {t("remoteControl.addDevice")}
                <span className="material-symbols-rounded" style={{ fontSize: 14 }} aria-hidden="true">open_in_new</span>
              </a>
              {!named && (
              <button
                onClick={handleRegenerate}
                disabled={busy}
                className="flex items-center justify-center gap-2 px-4 py-2.5 bg-white/[0.04] hover:bg-white/[0.08] disabled:bg-white/[0.02] disabled:text-[var(--text-muted)] disabled:cursor-not-allowed border border-white/[0.08] rounded-lg text-sm font-semibold text-[var(--text-secondary)] hover:text-[var(--text-primary)] transition-colors cursor-pointer"
              >
                <span
                  className={`material-symbols-rounded ${action === "regenerating" ? "animate-spin" : ""}`}
                  style={{ fontSize: 16 }}
                  aria-hidden="true"
                >
                  refresh
                </span>
                {action === "regenerating" ? t("remoteControl.regenerating") : t("remoteControl.regenerate")}
              </button>
              )}
            </div>
          </div>

          <button
            onClick={handleStop}
            disabled={busy}
            className="w-full px-4 py-2.5 bg-white/5 hover:bg-red-500/15 hover:text-red-300 text-[var(--text-secondary)] rounded-lg transition-colors border-none cursor-pointer text-sm"
          >
            {action === "stopping" ? t("remoteControl.stopping") : t("remoteControl.stop")}
          </button>
        </>
      )}

      {/* Failed */}
      {tunnelInstalled && svc === "failed" && (
        <div role="alert" aria-live="assertive" className="rounded-xl border border-red-500/30 bg-red-500/[0.08] p-4 flex gap-3">
          <span className="material-symbols-rounded text-red-400 shrink-0" style={{ fontSize: 20 }} aria-hidden="true">error</span>
          <div className="text-sm text-red-100/90 flex-1">
            <strong className="block mb-1">{t("remoteControl.failedTitle")}</strong>
            {t("remoteControl.failedDesc", { command: journalCmd }).split(journalCmd).map((seg, i, arr) => (
              <span key={i}>
                {seg}
                {i < arr.length - 1 && <code className="px-1 py-0.5 bg-black/30 rounded text-xs">{journalCmd}</code>}
              </span>
            ))}
          </div>
          <button
            onClick={handleStart}
            disabled={busy}
            className="shrink-0 self-start text-xs text-red-300 hover:text-red-200 bg-transparent border-none cursor-pointer underline underline-offset-2"
          >
            {t("remoteControl.retry")}
          </button>
        </div>
      )}

      {statusReadable && (
        <PairPhoneSection
          // A new section, so a new code, for each Remote Access state and address.
          key={isRunning ? `on ${url}` : "off"}
          remoteOn={isRunning}
          address={url}
          onStart={tunnelInstalled && !isStarting && !isRunning ? handleStart : null}
          startLabel={action === "starting" ? t("remoteControl.starting") : t("remoteControl.start")}
          startDisabled={busy}
        />
      )}
    </div>
  );
}
