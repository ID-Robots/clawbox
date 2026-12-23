"use client";

import { useCallback, useEffect, useRef, useState } from "react";
import { useReconnect } from "@/hooks/useReconnect";
import { wifiConnectStatusText, type WifiConnectStatus } from "@/components/WifiConnectedDialog";
import { copyToClipboard } from "@/lib/clipboard";
import type { WifiNetwork } from "@/lib/wifi-utils";
import type { SettingsContext } from "./context";

const REBOOT_PROBE_GRACE_MS = 8_000;

const REBOOT_PROBE_INTERVAL_MS = 3_000;

const REBOOT_PROBE_TIMEOUT_MS = 2_500;

const REBOOT_HARD_REDIRECT_MS = 45_000;

/** The box on the network: Wi-Fi, the saved networks, its own hotspot, and the name it answers to. Moved as it was from SettingsApp (TASK-3907). */
export function useNetwork({ t, reads, gate }: SettingsContext) {
  /* ── WiFi ── */
  const [ssid, setSsid] = useState("");
  const [wifiPass, setWifiPass] = useState("");
  const [wifiConnecting, setWifiConnecting] = useState(false);
  const [wifiStatus, setWifiStatus] = useState<{ type: "success" | "error" | "info"; message: string } | null>(null);
  const [wifiJoined, setWifiJoined] = useState<{ ssid: string; ip: string | null } | null>(null);
  // Settings still on screen: a connect's status poll stops once it is not.
  const wifiPollAliveRef = useRef(true);
  useEffect(() => {
    wifiPollAliveRef.current = true;
    return () => { wifiPollAliveRef.current = false; };
  }, []);
  /** The box has said which network it is on (or on none). */
  const [networkKnown, setNetworkKnown] = useState(false);
  const [connectedSSID, setConnectedSSID] = useState<string | null>(null);
  const [wifiQuality, setWifiQuality] = useState<{ signalDbm: number | null; bitrateMbps: number | null; pingMs: number | null }>({ signalDbm: null, bitrateMbps: null, pingMs: null });
  const [ethernet, setEthernet] = useState<{ connected: boolean; iface: string | null }>({ connected: false, iface: null });

  const [wifiNetworks, setWifiNetworks] = useState<WifiNetwork[] | null>(null);
  const [wifiScanning, setWifiScanning] = useState(false);
  const [showManualWifi, setShowManualWifi] = useState(false);

  const scanWifiNetworks = async () => {
    if (gate("network")) return;
    setWifiScanning(true);
    try {
      // Try live scan first, fall back to cached scan (live fails in AP mode)
      const res = await fetch("/setup-api/wifi/scan?live=1", { method: "POST" });
      if (res.ok) {
        const data = await res.json();
        if (data.networks?.length > 0) {
          setWifiNetworks(data.networks);
          setWifiScanning(false);
          return;
        }
      }
      const cached = await fetch("/setup-api/wifi/scan");
      if (cached.ok) {
        const data = await cached.json();
        setWifiNetworks(data.networks?.length > 0 ? data.networks : []);
      }
    } catch { /* ignored */ }
    setWifiScanning(false);
  };

  const selectNetwork = (net: { ssid: string }) => {
    setSsid(net.ssid);
    setShowManualWifi(false);
    setWifiPass("");
    setWifiStatus(null);
  };

  /* ── Hotspot ── */
  const [hotspotEnabled, setHotspotEnabled] = useState<boolean | null>(null);
  const [hotspotSSID, setHotspotSSID] = useState("ClawBox-Setup");
  const [hotspotToggling, setHotspotToggling] = useState(false);
  // The hotspot route saves the SETTINGS and then tries to move the radio, and
  // those are two different outcomes. It used to answer both with
  // `{ success: true, apRestarted: false }`, so a toggle whose AP command threw
  // flipped this switch and said nothing — a box still broadcasting behind a
  // control that reads "off". It now names the verdict; this is where a failed
  // one is shown.
  const [hotspotApWarning, setHotspotApWarning] = useState<string | null>(null);
  const [hotspotSSIDInput, setHotspotSSIDInput] = useState("ClawBox-Setup");
  const [hotspotSSIDSaving, setHotspotSSIDSaving] = useState(false);
  const [hotspotSSIDStatus, setHotspotSSIDStatus] = useState<{ type: "success" | "error"; message: string } | null>(null);
  const [hotspotHasPassword, setHotspotHasPassword] = useState(false);
  const [hotspotActive, setHotspotActive] = useState<boolean | null>(null);
  const [hotspotBlockedBy, setHotspotBlockedBy] = useState<string | null>(null);
  const [hotspotPassword, setHotspotPassword] = useState("");
  const [hotspotPasswordShow, setHotspotPasswordShow] = useState(false);
  const [hotspotPasswordSaving, setHotspotPasswordSaving] = useState(false);
  const [hotspotPasswordStatus, setHotspotPasswordStatus] = useState<{ type: "success" | "error"; message: string } | null>(null);
  const [hotspotConfirmEnable, setHotspotConfirmEnable] = useState(false);
  const [savedNetworks, setSavedNetworks] = useState<{ name: string; priority: number; device: string | null }[]>([]);
  const [savedEditing, setSavedEditing] = useState<string | null>(null);
  const [savedNewPassword, setSavedNewPassword] = useState("");
  const [savedShowPassword, setSavedShowPassword] = useState(false);
  const [savedBusy, setSavedBusy] = useState<string | null>(null);
  const [savedStatus, setSavedStatus] = useState<{ type: "success" | "error"; message: string } | null>(null);
  const refreshSavedNetworks = async () => {
    try {
      const r = await fetch("/setup-api/wifi/saved");
      if (!r.ok) throw new Error(`HTTP ${r.status}`);
      const d = await r.json();
      if (Array.isArray(d.profiles)) setSavedNetworks(d.profiles);
    } catch (err) {
      console.warn("[SettingsApp] refreshSavedNetworks failed:", err);
    }
  };
  // eslint-disable-next-line react-hooks/set-state-in-effect -- the read this effect starts; moved as it was
  useEffect(() => { if (reads) void refreshSavedNetworks(); }, [reads]);
  const updateSavedPassword = async (name: string) => {
    if (gate("network")) return;
    if (savedNewPassword.length < 8 || savedNewPassword.length > 63) {
      setSavedStatus({ type: "error", message: t("settings.security.wifiPasswordLength") });
      return;
    }
    setSavedBusy(name); setSavedStatus(null);
    try {
      const r = await fetch("/setup-api/wifi/update", {
        method: "POST", headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ ssid: name, password: savedNewPassword, action: "update" }),
      });
      const d = await r.json();
      if (!r.ok) throw new Error(d.error || t("settings.security.failed"));
      setSavedStatus({ type: "success", message: t("settings.security.wifiPasswordUpdated", { ssid: name }) });
      setSavedEditing(null); setSavedNewPassword("");
    } catch (err) {
      setSavedStatus({ type: "error", message: err instanceof Error ? err.message : t("settings.security.failed") });
    } finally {
      setSavedBusy(null);
    }
  };
  const forgetSavedNetwork = async (name: string) => {
    if (gate("network")) return;
    setSavedBusy(name); setSavedStatus(null);
    try {
      const r = await fetch("/setup-api/wifi/update", {
        method: "POST", headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ ssid: name, action: "forget" }),
      });
      const d = await r.json();
      if (!r.ok) throw new Error(d.error || t("settings.security.failed"));
      setSavedStatus({ type: "success", message: t("set.wifi.forgot", { name }) });
      void refreshSavedNetworks();
    } catch (err) {
      setSavedStatus({ type: "error", message: err instanceof Error ? err.message : t("settings.security.failed") });
    } finally {
      setSavedBusy(null);
    }
  };

  /* ── Local URL (mDNS hostname) ── */
  const [hostname, setHostname] = useState<string>("");
  const [ipv4, setIpv4] = useState<string>("");
  const [hostnameInput, setHostnameInput] = useState<string>("");
  const [hostnameStatus, setHostnameStatus] = useState<{ type: "success" | "error"; message: string } | null>(null);
  const [hostnameSaving, setHostnameSaving] = useState(false);
  const [hostnameConfirm, setHostnameConfirm] = useState(false);
  const [hostnameRebootTo, setHostnameRebootTo] = useState<string | null>(null);
  // After a device rename the box reboots and reappears at a new .local origin;
  // poll it, then redirect there — with a hard fallback so we never hang if the
  // cross-origin probe is unreliable. Same grace/poll/settle engine as the
  // setup handoff overlays (see useReconnect).
  useReconnect({
    enabled: !!hostnameRebootTo,
    // no-cors: the response is opaque so we can't inspect status, but any
    // fulfilled fetch means TCP+HTTP completed — enough signal the box is back.
    probe: async () => {
      try {
        await fetch(`${hostnameRebootTo}setup-api/setup/status`, {
          method: "GET",
          mode: "no-cors",
          cache: "no-store",
          signal: AbortSignal.timeout(REBOOT_PROBE_TIMEOUT_MS),
        });
        return true;
      } catch {
        return false;
      }
    },
    onReady: () => {
      if (hostnameRebootTo) window.location.replace(hostnameRebootTo);
    },
    graceMs: REBOOT_PROBE_GRACE_MS,
    intervalMs: REBOOT_PROBE_INTERVAL_MS,
    hardTimeoutMs: REBOOT_HARD_REDIRECT_MS,
  });
  const localUrl = hostname ? `${hostname}.local` : "";
  const proto = typeof window !== "undefined" ? window.location.protocol : "http:";
  const port = typeof window !== "undefined" && window.location.port ? `:${window.location.port}` : "";
  const fullLocalUrl = localUrl ? `${proto}//${localUrl}${port}` : "";
  // Prefer the IP: on home networks the access point often drops wired→Wi-Fi
  // mDNS multicast, so `<hostname>.local` resolution is unreliable. The IP is
  // the dependable address; `.local` is shown as a best-effort fallback.
  const ipUrl = ipv4 ? `${proto}//${ipv4}${port}` : "";
  const primaryUrl = ipUrl || fullLocalUrl;
  const primaryLabel = ipv4 || localUrl;
  const [copiedLocalUrl, setCopiedLocalUrl] = useState(false);
  const copyLocalUrl = async () => {
    if (!primaryUrl) return;
    // Shared helper — falls back to the textarea + execCommand path on
    // plain http origins (clawbox.local etc.) where the modern Clipboard
    // API is blocked by the secure-context requirement.
    if (await copyToClipboard(primaryUrl)) {
      setCopiedLocalUrl(true);
      setTimeout(() => setCopiedLocalUrl(false), 1500);
    }
  };

  // The switch and the radio, read together. `enabled` is the switch the AP
  // scripts obey; `active` is whether the AP is really up. They can disagree
  // (a stop that failed), and the card shows both. Re-read after every toggle,
  // because the radio's answer is the one that counts (#1517).
  //
  // Only the newest read is applied. The switch unlocks before the re-read
  // after a toggle lands, so an owner can switch off and on again while the
  // first read is still probing the radio; answering last, it would set the
  // switch back to off. Every read, toggle and save takes a new generation.
  const hotspotStatusGen = useRef(0);
  const loadHotspotStatus = useCallback((withSsidInput: boolean) => {
    const gen = ++hotspotStatusGen.current;
    // Only a 200 is an answer: an error body has no `enabled`, and reading it
    // as "on" with the default name would let the next toggle rename the AP.
    fetch("/setup-api/system/hotspot").then(r => (r.ok ? r.json() : null)).then(d => {
      if (gen !== hotspotStatusGen.current) return;
      if (!d || typeof d.enabled !== "boolean") return;
      setHotspotEnabled(d.enabled);
      if (d.ssid) {
        setHotspotSSID(d.ssid);
        if (withSsidInput) setHotspotSSIDInput(d.ssid);
      }
      setHotspotHasPassword(!!d.hasPassword);
      setHotspotActive(!!d.active);
      setHotspotBlockedBy(d.blockedBy ?? null);
    }).catch(() => {});
  }, []);

  useEffect(() => {
    if (!reads) return;
    fetch("/setup-api/wifi/status").then(r => (r.ok ? r.json() : null)).then(d => {
      if (!d) return;
      setNetworkKnown(true);
      if (d.connected && d.ssid) setConnectedSSID(d.ssid);
      setWifiQuality({ signalDbm: d.signalDbm ?? null, bitrateMbps: d.bitrateMbps ?? null, pingMs: d.pingMs ?? null });
    }).catch(() => {});
    fetch("/setup-api/wifi/ethernet").then(r => r.json()).then(d => {
      setEthernet({ connected: !!d.connected, iface: d.iface ?? null });
    }).catch(() => {});
    loadHotspotStatus(true);
    fetch("/setup-api/system/hostname").then(r => r.json()).then(d => {
      if (d.hostname) {
        setHostname(d.hostname);
        setHostnameInput(d.hostname);
      }
      if (typeof d.ipv4 === "string") setIpv4(d.ipv4);
    }).catch(() => {});
  }, [reads, loadHotspotStatus]);

  const saveHostname = async () => {
    const name = hostnameInput.trim().toLowerCase().replace(/\.local$/, "");
    if (!/^[a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?$/.test(name)) {
      setHostnameStatus({ type: "error", message: t("settings.hostnameInvalid") });
      return;
    }
    if (name === hostname) {
      setHostnameConfirm(false);
      return;
    }
    setHostnameSaving(true);
    setHostnameStatus(null);
    try {
      const res = await fetch("/setup-api/system/hostname", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ hostname: name }),
      });
      // 502 WITH `success` = renamed, but the gateway has not come back with the
      // new allowed-origins list. The reboot below is what completes the rename
      // and starts the gateway clean, so it must still happen — treating that as
      // a failed save would strand the box mid-rename and report a change that
      // in fact went through. `success` is required, not just the status, so a
      // 502 from anywhere else stays the error it is. `=== true`, not a truthy
      // read: `res.json()` is an open record the assertion does not enforce, so
      // a body carrying `success` as a string would otherwise buy a reboot over
      // a rename that never landed. Same strict form as the Telegram saves and
      // /setup-api/providers/default.
      const data = await res.json().catch(() => ({} as { error?: string; success?: boolean }));
      if (!res.ok && !(res.status === 502 && data.success === true)) {
        setHostnameStatus({ type: "error", message: data.error || t("settings.hostnameSaveFailed") });
        setHostnameSaving(false);
        setHostnameConfirm(false);
        return;
      }
      setHostnameStatus({ type: "success", message: t("settings.hostnameRestarting", { fqdn: `${name}.local` }) });
      setHostnameConfirm(false);
      const proto = typeof window !== "undefined" ? window.location.protocol : "http:";
      const port = typeof window !== "undefined" && window.location.port ? `:${window.location.port}` : "";
      const newUrl = `${proto}//${name}.local${port}/`;
      setHostnameRebootTo(newUrl);
      try {
        await fetch("/setup-api/system/power", {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ action: "restart" }),
        });
      } catch { /* device reboots, connection drops */ }
    } catch (err) {
      setHostnameStatus({ type: "error", message: err instanceof Error ? err.message : t("settings.hostnameSaveFailed") });
      setHostnameSaving(false);
      setHostnameConfirm(false);
    }
  };

  /**
   * What a 200 from the hotspot route actually achieved.
   *
   * `apAction` separates the three things the old `apRestarted: false` collapsed
   * into one: a deliberate deferral (the radio is a client, so bouncing the AP
   * would sever this connection), a clean stop, and a toggle that THREW. Only
   * the last one is a problem, and only it carries a `warning`.
   */
  const readHotspotVerdict = async (res: Response): Promise<string | null> => {
    const data = await res.json().catch(() => ({})) as { apAction?: unknown; warning?: unknown };
    if (data.apAction !== "failed") return null;
    return typeof data.warning === "string" && data.warning.trim()
      ? data.warning
      : "Your hotspot settings were saved, but the hotspot itself did not change.";
  };

  const performHotspotToggle = async (newEnabled: boolean) => {
    if (gate("network")) return;
    // A read still in flight from before this toggle answers for the old state.
    hotspotStatusGen.current++;
    setHotspotToggling(true);
    setHotspotApWarning(null);
    try {
      const res = await fetch("/setup-api/system/hotspot", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ ssid: hotspotSSID, enabled: newEnabled }),
      });
      if (!res.ok) throw new Error((await res.json().catch(() => ({}))).error || "Failed");
      // The switch follows the SAVED setting, which did change. What may not
      // have changed is the radio, and that is what the warning is for — the
      // "off" case especially, where a box goes on broadcasting behind a
      // control that says it stopped.
      setHotspotEnabled(newEnabled);
      setHotspotApWarning(await readHotspotVerdict(res));
    } catch { /* the re-read below shows what is real */ } finally {
      setHotspotToggling(false);
      // What the switch and the radio did is read back, not assumed: after a
      // save that failed half-way too.
      loadHotspotStatus(false);
    }
  };

  const toggleHotspot = () => {
    if (gate("network")) return;
    const newEnabled = !hotspotEnabled;
    // Enabling the AP while WiFi is the uplink will drop the WiFi connection
    // (single radio). Confirm so the user isn't surprised.
    if (newEnabled && connectedSSID && !ethernet.connected) {
      setHotspotConfirmEnable(true);
      return;
    }
    void performHotspotToggle(newEnabled);
  };

  const saveHotspotSSID = async () => {
    if (gate("network")) return;
    const next = hotspotSSIDInput.trim();
    if (!next) {
      setHotspotSSIDStatus({ type: "error", message: t("settings.hotspotNameRequired") });
      return;
    }
    if (next.length > 32) {
      setHotspotSSIDStatus({ type: "error", message: t("settings.hotspotNameTooLong") });
      return;
    }
    if (next === hotspotSSID) return;
    // A read from before this rename would put the old name back.
    hotspotStatusGen.current++;
    setHotspotSSIDSaving(true);
    setHotspotSSIDStatus(null);
    try {
      const res = await fetch("/setup-api/system/hotspot", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ ssid: next, enabled: hotspotEnabled ?? true }),
      });
      if (!res.ok) {
        const data = await res.json().catch(() => ({}));
        throw new Error(data.error || "Failed");
      }
      setHotspotSSID(next);
      // The AP verdict lives in ONE place — the card-level warning — and is
      // written on every AP outcome, `null` included. Setting it only on
      // failure would leave a stale warning from an earlier failed toggle
      // sitting over a save that has since worked, which is the same class of
      // wrong answer this PR is about. The field status stays about the field:
      // the name WAS saved, whatever the radio did.
      setHotspotApWarning(await readHotspotVerdict(res));
      setHotspotSSIDStatus({ type: "success", message: t("settings.hotspotNameUpdated") });
    } catch (err) {
      setHotspotSSIDStatus({ type: "error", message: err instanceof Error ? err.message : t("settings.security.failed") });
    } finally {
      setHotspotSSIDSaving(false);
    }
  };

  const saveHotspotPassword = async () => {
    if (gate("network")) return;
    if (hotspotPassword.length < 8) {
      setHotspotPasswordStatus({ type: "error", message: t("credentials.hotspotPasswordMinLength") });
      return;
    }
    if (hotspotPassword.length > 63) {
      setHotspotPasswordStatus({ type: "error", message: t("settings.hotspotPasswordTooLong") });
      return;
    }
    hotspotStatusGen.current++;
    setHotspotPasswordSaving(true);
    setHotspotPasswordStatus(null);
    try {
      const res = await fetch("/setup-api/system/hotspot", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ ssid: hotspotSSID, password: hotspotPassword, enabled: hotspotEnabled ?? true }),
      });
      if (!res.ok) {
        const data = await res.json().catch(() => ({}));
        throw new Error(data.error || "Failed");
      }
      setHotspotHasPassword(true);
      setHotspotPassword("");
      // Same rule as the SSID save above: one home for the AP verdict, written
      // on every outcome so a later success clears an earlier failure.
      setHotspotApWarning(await readHotspotVerdict(res));
      setHotspotPasswordStatus({ type: "success", message: t("settings.hotspotPasswordUpdated") });
    } catch (err) {
      setHotspotPasswordStatus({ type: "error", message: err instanceof Error ? err.message : t("settings.security.failed") });
    } finally {
      setHotspotPasswordSaving(false);
    }
  };

  const connectWifi = async () => {
    if (gate("network")) return;
    const target = ssid.trim();
    // Enter in the password field reaches here too: one switch at a time.
    if (!target || wifiConnecting) return;
    setWifiConnecting(true);
    setWifiStatus({ type: "info", message: `${t("wifi.handoffJoining", { ssid: target })}…` });
    try {
      const res = await fetch("/setup-api/wifi/connect", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ ssid: target, password: wifiPass }),
      });
      if (!res.ok) throw new Error((await res.json().catch(() => ({}))).error || "Failed");
    } catch (err) {
      setWifiStatus({ type: "error", message: err instanceof Error ? err.message : t("settings.connectionFailed") });
      setWifiConnecting(false);
      return;
    }
    // The POST only starts the switch; how it goes (turning the radio on,
    // leaving the hotspot, the verdict) comes from connect-status. The box may
    // drop off mid-switch when this page reaches it over that same WiFi.
    const deadline = Date.now() + 180_000;
    const poll = async () => {
      if (!wifiPollAliveRef.current) return;
      try {
        // A box dropping off mid-switch can leave a request hanging rather than
        // failing: give each one 5 s, then call it off.
        const request = new AbortController();
        const timer = setTimeout(() => request.abort(), 5000);
        const s: WifiConnectStatus = await fetch("/setup-api/wifi/connect-status", { cache: "no-store", signal: request.signal })
          .then((r) => r.json())
          .finally(() => clearTimeout(timer));
        if (s.phase === "connected") {
          setWifiStatus(null);
          setConnectedSSID(target);
          setSsid("");
          setWifiPass("");
          setWifiConnecting(false);
          setWifiJoined({ ssid: s.ssid || target, ip: s.ip ?? null });
          return;
        }
        const text = wifiConnectStatusText(t, s, target);
        if (text) setWifiStatus(text);
        if (s.phase === "failed") {
          setWifiConnecting(false);
          return;
        }
      } catch {
        // Unreachable mid-switch: keep asking until the deadline.
      }
      if (Date.now() > deadline) {
        setWifiStatus({ type: "error", message: t("settings.connectionFailed") });
        setWifiConnecting(false);
        return;
      }
      setTimeout(() => { void poll(); }, 1500);
    };
    setTimeout(() => { void poll(); }, 1000);
  };

  return {
    ssid,
    setSsid,
    wifiPass,
    setWifiPass,
    wifiConnecting,
    setWifiConnecting,
    wifiStatus,
    setWifiStatus,
    wifiJoined,
    setWifiJoined,
    wifiPollAliveRef,
    networkKnown,
    connectedSSID,
    setConnectedSSID,
    wifiQuality,
    setWifiQuality,
    ethernet,
    setEthernet,
    wifiNetworks,
    setWifiNetworks,
    wifiScanning,
    setWifiScanning,
    showManualWifi,
    setShowManualWifi,
    scanWifiNetworks,
    selectNetwork,
    hotspotEnabled,
    setHotspotEnabled,
    hotspotSSID,
    setHotspotSSID,
    hotspotToggling,
    setHotspotToggling,
    hotspotApWarning,
    setHotspotApWarning,
    hotspotSSIDInput,
    setHotspotSSIDInput,
    hotspotSSIDSaving,
    setHotspotSSIDSaving,
    hotspotSSIDStatus,
    setHotspotSSIDStatus,
    hotspotHasPassword,
    setHotspotHasPassword,
    hotspotActive,
    setHotspotActive,
    hotspotBlockedBy,
    setHotspotBlockedBy,
    hotspotPassword,
    setHotspotPassword,
    hotspotPasswordShow,
    setHotspotPasswordShow,
    hotspotPasswordSaving,
    setHotspotPasswordSaving,
    hotspotPasswordStatus,
    setHotspotPasswordStatus,
    hotspotConfirmEnable,
    setHotspotConfirmEnable,
    savedNetworks,
    setSavedNetworks,
    savedEditing,
    setSavedEditing,
    savedNewPassword,
    setSavedNewPassword,
    savedShowPassword,
    setSavedShowPassword,
    savedBusy,
    setSavedBusy,
    savedStatus,
    setSavedStatus,
    refreshSavedNetworks,
    updateSavedPassword,
    forgetSavedNetwork,
    hostname,
    setHostname,
    ipv4,
    setIpv4,
    hostnameInput,
    setHostnameInput,
    hostnameStatus,
    setHostnameStatus,
    hostnameSaving,
    setHostnameSaving,
    hostnameConfirm,
    setHostnameConfirm,
    hostnameRebootTo,
    setHostnameRebootTo,
    localUrl,
    proto,
    port,
    fullLocalUrl,
    ipUrl,
    primaryUrl,
    primaryLabel,
    copiedLocalUrl,
    setCopiedLocalUrl,
    copyLocalUrl,
    hotspotStatusGen,
    loadHotspotStatus,
    saveHostname,
    readHotspotVerdict,
    performHotspotToggle,
    toggleHotspot,
    saveHotspotSSID,
    saveHotspotPassword,
    connectWifi,
  };
}
