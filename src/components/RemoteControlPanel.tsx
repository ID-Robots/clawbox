"use client";

import { useCallback, useEffect, useRef, useState } from "react";
import { useOffScreen } from "@/lib/mobile-back";
import { QRCodeSVG } from "qrcode.react";
import { useT } from "@/lib/i18n";
import { copyToClipboard } from "@/lib/clipboard";
import { Button, ButtonLink, Buttons, Loading, Note, Pad, Row, Section, Status, Switch } from "./kit";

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
  const { t, locale, localeResolved } = useT();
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
  const offScreen = useOffScreen();
  useEffect(() => {
    if (!code || offScreen) return;
    const timer = setTimeout(() => setExpired(true), Math.max(0, code.expiresAt - Date.now()));
    const poll = setInterval(async () => {
      const now = await loadDevices();
      // Only this code: a poll still in flight when a newer one was made must not take that one.
      if (now?.some((d) => d.codeId === code.id)) setCode((c) => (c?.id === code.id ? null : c));
    }, 4_000);
    return () => { clearTimeout(timer); clearInterval(poll); };
  }, [code, offScreen, loadDevices]);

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
    return Number.isFinite(ms) ? new Date(ms).toLocaleString(localeResolved ? locale : undefined, { dateStyle: "medium", timeStyle: "short" }) : "—";
  };

  return (
    <Section title={t("remoteControl.pair.title")} about={t(remoteOn ? "remoteControl.pair.desc" : "remoteControl.pair.offDesc")}>
      {error && <Pad><Note tone="bad">{error}</Note></Pad>}
      <Pad>
        {!remoteOn && onStart && <Buttons><Button kind="main" disabled={startDisabled} onClick={onStart}>{startLabel}</Button></Buttons>}
        {remoteOn && code && !expired && (
          <div className="set-scan">
            <span className="set-qr" data-testid="pair-phone-qr"><QRCodeSVG value={code.url} size={200} level="M" bgColor="#ffffff" fgColor="#000000" /></span>
            <div><p>{t("remoteControl.pair.codeHint")}</p></div>
          </div>
        )}
        {remoteOn && code && expired && <p>{t("remoteControl.pair.expired")}</p>}
        {remoteOn && (!code || expired) && <Buttons><Button kind="main" icon="qr_code_2" busy={making} onClick={() => void makeCode()}>{t(code ? "remoteControl.pair.newCode" : "remoteControl.pair.show")}</Button></Buttons>}
      </Pad>
      {devices && devices.length === 0 && <Row label={<span style={{ color: "var(--k-ink-3)" }}>{t("remoteControl.pair.noDevices")}</span>} />}
      {devices && devices.length > 0 && (
        <ul className="set-rows" data-testid="paired-devices" aria-label={t("remoteControl.pair.devicesTitle")}>
          {devices.map((d) => (
            <li key={d.id}>
              <Row wrap icon="smartphone" label={<>{d.name || t("remoteControl.pair.unknownDevice")} <span style={{ color: "var(--k-ink-3)", fontWeight: 400 }}>· {d.username}</span></>} help={`${t("remoteControl.pair.pairedAt", { date: when(d.pairedAt) })} · ${t("remoteControl.pair.lastSeen", { date: when(d.lastSeen) })}`}>
                <Button kind="quiet" small tone="bad" onClick={() => void revoke(d.id)}>{t("remoteControl.pair.revoke")}</Button>
              </Row>
              {d.current && pushKey !== null ? (
                <>
                  <Row label={t("remoteControl.pair.pushLabel")}><Switch on={d.push === true} label={t("remoteControl.pair.pushLabel")} disabled={pushBusy} onChange={() => void (d.push ? switchPushOff(d.id, true) : switchPushOn())} /></Row>
                  {!d.push && pushBlock && <p className="k-small" style={{ padding: "0 18px 12px" }} data-testid="push-blocked">{pushBlockText(pushBlock)}</p>}
                </>
              ) : pushOwner && (
                <div className="k-btns k-small" style={{ padding: "0 18px 12px 57px" }}>
                  <span>{d.push ? t("remoteControl.pair.pushOn") : t("remoteControl.pair.pushOff")}</span>
                  {d.push && <button type="button" className="k-link" onClick={() => void switchPushOff(d.id, false)} disabled={pushBusy}>{t("remoteControl.pair.pushTurnOff")}</button>}
                </div>
              )}
              {d.current && pushKey === null && pushDown && <p className="k-small" style={{ padding: "0 18px 12px" }} data-testid="push-unavailable">{t("remoteControl.pair.pushFailed")}</p>}
            </li>
          ))}
        </ul>
      )}
    </Section>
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

  /** Counts the status requests: only the newest may change what is shown. */
  const statusRead = useRef(0);
  const fetchStatus = useCallback(async (): Promise<StatusResponse | null> => {
    const read = ++statusRead.current;
    try {
      const res = await fetch("/setup-api/portal/status", { cache: "no-store" });
      if (!res.ok) throw new Error(`Status ${res.status}`);
      const data = await res.json() as StatusResponse | null;
      if (!data?.tunnel || typeof data.tunnel.installed !== "boolean") {
        throw new Error(t("remoteControl.loadFailed"));
      }
      if (read !== statusRead.current) return data;
      setStatus(data);
      setStatusReadable(true);
      setStatusError(null);
      return data;
    } catch (err) {
      if (read !== statusRead.current) return null;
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

  const offScreen = useOffScreen();
  useEffect(() => {
    if (offScreen) return;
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
  }, [fetchStatus, offScreen]);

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

  if (loading && !status) return <Loading label={t("settings.loadingRemote")} />;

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
    <div className="set-stack">
      {statusError && <Note tone="bad">{statusError}</Note>}
      {error && <Note tone="bad">{error}</Note>}
      {bootWarning && <Note tone="warn">{bootWarning}</Note>}

      {statusReadable && !tunnelInstalled && (
        <Section>
          <Row icon="download" label={t("remoteControl.tunnelNotInstalled")} help={t("remoteControl.tunnelInstallDesc")} wrap>
            <Button kind="main" busy={installState === "installing"} onClick={() => void handleInstallTunnel()}>{installState === "installing" ? t("remoteControl.tunnelInstalling") : t("remoteControl.tunnelInstallButton")}</Button>
          </Row>
          {installError && <Pad><Note tone="bad">{installError}</Note></Pad>}
        </Section>
      )}

      {/* Off, starting, on, or stopped by a fault: one row, with the one thing to press. */}
      {tunnelInstalled && (
        <Section>
          {svc !== "active" && svc !== "activating" && svc !== "failed" && (
            <Row icon="cloud_off" label={t("remoteControl.offTitle")} help={t("remoteControl.offDesc")} wrap><Button icon="play_arrow" disabled={busy} onClick={() => void handleStart()}>{action === "starting" ? t("remoteControl.starting") : t("remoteControl.start")}</Button></Row>
          )}
          {isStarting && (
            <Row label={<Status tone="busy" live>{t("remoteControl.negotiating")}</Status>} help={t("remoteControl.negotiatingHint")} wrap><Button disabled={busy} onClick={() => void handleStop()}>{action === "stopping" ? t("remoteControl.stopping") : t("remoteControl.cancel")}</Button></Row>
          )}
          {svc === "failed" && (
            <Row icon="error" label={t("remoteControl.failedTitle")} help={t("remoteControl.failedDesc", { command: journalCmd })} wrap><Button disabled={busy} onClick={() => void handleStart()}>{t("remoteControl.retry")}</Button></Row>
          )}
          {isRunning && (
            <>
              <Row icon="cloud_done" label={t("remoteControl.onlineTitle")} help={t("remoteControl.onlineDesc")} wrap>
                <Status tone="good">{t("set.on")}</Status>
                <Button small disabled={busy} onClick={() => void handleStop()}>{action === "stopping" ? t("remoteControl.stopping") : t("remoteControl.stop")}</Button>
              </Row>
              {/* The address is READ, not typed: it wraps instead of being cut, so nobody copies half of one by eye. */}
              <Row wrap label={<span id="tunnel-url-label" className="k-small">{t(named ? "remoteControl.namedUrlLabel" : "remoteControl.tunnelUrlLabel")}</span>} help={<span data-testid="remote-control-tunnel-url" aria-labelledby="tunnel-url-label" className="k-mono" style={{ fontSize: 15, color: "var(--k-ink)", userSelect: "all" }}>{url}</span>}>
                <Button small icon={copied ? "check" : "content_copy"} aria-label={t("remoteControl.copy")} onClick={() => void copyUrl()}>{copied ? t("remoteControl.copied") : t("remoteControl.copy")}</Button>
              </Row>
              <Pad>
                {named && <p className="k-small" data-testid="remote-control-named-desc">{t("remoteControl.namedUrlDesc")}</p>}
                <Buttons>
                  <ButtonLink kind="quiet" icon="open_in_new" href={`${status?.portalWeb ?? "https://clawbox.com"}/portal/devices`}>{t("remoteControl.addDevice")}</ButtonLink>
                  {!named && <Button kind="quiet" icon="refresh" busy={action === "regenerating"} disabled={busy} onClick={() => void handleRegenerate()}>{action === "regenerating" ? t("remoteControl.regenerating") : t("remoteControl.regenerate")}</Button>}
                </Buttons>
              </Pad>
            </>
          )}
        </Section>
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
