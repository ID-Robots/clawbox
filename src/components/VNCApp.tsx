"use client";

import { useEffect, useImperativeHandle, useRef, useState, useCallback, type Ref } from "react";
import { useT } from "@/lib/i18n";
import { getTrackedVncKey, type TrackedKey } from "@/lib/vnc-keys";
import { copyToClipboard } from "@/lib/clipboard";
import {
  fetchSetupJson,
  SETUP_AUTH_EXPIRED_MESSAGE,
  type SetupFetchOutcome,
} from "@/lib/fetch-setup-json";

type ConnectionStatus = "connecting" | "connected" | "disconnected" | "error";

const REMOTE_MODIFIER_RELEASES: TrackedKey[] = [
  { code: "ControlLeft", keysym: 0xffe3 },
  { code: "ControlRight", keysym: 0xffe4 },
  { code: "AltLeft", keysym: 0xffe9 },
  { code: "AltRight", keysym: 0xffea },
  { code: "MetaLeft", keysym: 0xffe7 },
  { code: "MetaRight", keysym: 0xffe8 },
  { code: "ShiftLeft", keysym: 0xffe1 },
  { code: "ShiftRight", keysym: 0xffe2 },
];
const REMOTE_MODIFIER_CODES = new Set(REMOTE_MODIFIER_RELEASES.map((key) => key.code));

function isEditableTarget(target: EventTarget | null): target is HTMLElement {
  if (!(target instanceof HTMLElement)) return false;
  return target.isContentEditable || ["INPUT", "TEXTAREA", "SELECT"].includes(target.tagName);
}

function apiError(data: unknown): string | undefined {
  if (!data || typeof data !== "object" || !("error" in data)) return undefined;
  return typeof data.error === "string" ? data.error : undefined;
}

/** What a host can ask of the screen from outside: open the paste dialog. */
export interface VNCHandle {
  openPaste: () => void;
}

export interface VNCAppProps {
  /**
   * A picture only: no keys, no clicks reach the guest. The Coding Agent's
   * run page embeds the screen this way, so a stray click on the preview
   * cannot steer the browser a run is driving.
   */
  viewOnly?: boolean;
  /**
   * Where the paste button lives. `overlay` (the default) draws it over the
   * screen's top-right, the way the VNC app always has; `hidden` leaves it
   * to a host that offers the same action from its own toolbar — the
   * Browser app's single header — through `ref.openPaste()`.
   */
  pasteButton?: "overlay" | "hidden";
  /**
   * An extra screen to watch instead of the box's own, by the id the screen
   * list gave (TASK-3885) — never a port. Fixed for the life of the component:
   * a host switches screens by mounting it again (`key`). On an extra screen
   * the paste bridge is off — it writes the box's own display, not this one —
   * and the repair flow (which reinstalls the box's own VNC) is not offered.
   */
  screen?: string;
  ref?: Ref<VNCHandle>;
}

export default function VNCApp({ viewOnly = false, pasteButton = "overlay", screen, ref }: VNCAppProps = {}) {
  const { t } = useT();
  const canvasContainerRef = useRef<HTMLDivElement>(null);
  const rfbRef = useRef<InstanceType<typeof import("@novnc/novnc").default> | null>(null);
  const vncFocusedRef = useRef(false);
  const pressedKeysRef = useRef<Map<string, TrackedKey>>(new Map());
  const [status, setStatus] = useState<ConnectionStatus>("connecting");
  const [error, setError] = useState<string | null>(null);
  const [vncInfo, setVncInfo] = useState<{ host: string; wsPort: number } | null>(null);
  // An extra screen's VNC password, handed over by the gated route for this
  // picture only; the box's own screen has none.
  const screenPasswordRef = useRef("");
  // Install/repair flow: when the VNC API is unreachable or reports VNC as
  // missing, the user can trigger `install.sh --step vnc_install` by POSTing
  // { step: "vnc_install" } to /setup-api/install/run-step (there is no
  // dedicated /setup-api/vnc/repair route). On success we reboot to make sure
  // the freshly installed clawbox-vnc / websockify services come up cleanly.
  const [repairState, setRepairState] = useState<"idle" | "repairing" | "rebooting" | "failed">("idle");
  const [repairError, setRepairError] = useState<string | null>(null);
  const [pasteOpen, setPasteOpen] = useState(false);
  const [pasteText, setPasteText] = useState("");
  const [pasteBusy, setPasteBusy] = useState(false);
  const [pasteError, setPasteError] = useState<string | null>(null);
  const pasteTextareaRef = useRef<HTMLTextAreaElement>(null);
  // Mirrors pasteOpen so the focus/keyboard handlers (which live in effect
  // closures and can't see React state updates directly) can short-circuit
  // when the paste modal is open.
  const pasteOpenRef = useRef(false);

  // Toast surfaced when the guest copies but the host clipboard API was
  // blocked (HTTP origin, no permission). Lets the user click "Copy" with
  // a real user gesture so `document.execCommand('copy')` succeeds.
  const [copyToast, setCopyToast] = useState<{ text: string; copied: boolean } | null>(null);
  const copyToastTimerRef = useRef<number | null>(null);
  // Guards rapid-fire reads of the guest CLIPBOARD — noVNC emits the
  // `clipboard` event on every RFB ServerCutText message, which can stack
  // when an X clipboard manager re-asserts ownership. The inflight flag
  // collapses duplicate fetches; the `pending` flag remembers that another
  // change arrived while we were mid-fetch so we re-fetch exactly once.
  const remoteClipboardInflightRef = useRef(false);
  const remoteClipboardPendingRef = useRef(false);
  const authExpiredRef = useRef(false);
  const [authExpired, setAuthExpired] = useState(false);
  // Late-bound refs so the Ctrl+V handler (which lives inside a useEffect
  // closure declared before openPasteModal / writeAndPaste exist) can call
  // them. Filled in via a `useEffect` further down.
  const openPasteModalRef = useRef<(() => void) | null>(null);
  // Mirrors the prop for the connect effect, which runs once per screen and
  // must not reconnect because the host flipped view-only.
  const viewOnlyRef = useRef(viewOnly);
  useEffect(() => {
    viewOnlyRef.current = viewOnly;
    if (rfbRef.current) {
      rfbRef.current.viewOnly = viewOnly;
      rfbRef.current.focusOnClick = !viewOnly;
    }
  }, [viewOnly]);
  useImperativeHandle(ref, () => ({ openPaste: () => { if (!viewOnlyRef.current && !screen) openPasteModalRef.current?.(); } }), [screen]);
  const writeAndPasteRef = useRef<((text: string) => Promise<boolean>) | null>(null);
  // Same trick for the noVNC `clipboard` event handler — it fires when the
  // guest copies, but the payload is Latin-1-mangled; we use the event as a
  // change signal and read the real UTF-8 via xclip on the server.
  const fetchRemoteClipboardRef = useRef<(() => Promise<void>) | null>(null);

  const handleAuthExpired = useCallback(() => {
    if (authExpiredRef.current) return;
    authExpiredRef.current = true;
    remoteClipboardPendingRef.current = false;
    setAuthExpired(true);
    setVncInfo(null);
    setStatus("error");
    setError(SETUP_AUTH_EXPIRED_MESSAGE);
    setRepairState("failed");
    setRepairError(null);
    setPasteError(SETUP_AUTH_EXPIRED_MESSAGE);
  }, []);

  // Fetch a setup endpoint and fold in expired-session handling: on an expired
  // session, show the auth-expired screen and return null so callers can bail
  // with their own return value; otherwise return the resolved outcome.
  const setupFetch = useCallback(
    async <T,>(
      input: RequestInfo | URL,
      init?: RequestInit,
    ): Promise<SetupFetchOutcome<T> | null> => {
      const result = await fetchSetupJson<T>(input, init);
      if (result.kind === "auth-expired") {
        handleAuthExpired();
        return null;
      }
      return result;
    },
    [handleAuthExpired],
  );

  const checkVnc = useCallback(async () => {
    try {
      if (screen) {
        // An extra screen has no websockify of its own to check: the server
        // bridges it. What it needs first is its password, if it has one.
        const creds = await setupFetch<{ password?: string | null }>("/setup-api/vnc/screens/password", {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ screen }),
        });
        if (!creds) return;
        if (creds.kind === "error") {
          setStatus("error");
          setError(apiError(creds.data) || `VNC check failed (HTTP ${creds.response.status})`);
          return;
        }
        screenPasswordRef.current = creds.data.password ?? "";
        setVncInfo({ host: window.location.hostname, wsPort: 0 });
        return;
      }
      const result = await setupFetch<{ available?: boolean; wsPort?: number; error?: string }>(
        "/setup-api/vnc",
      );
      if (!result) return;
      if (result.kind === "error") {
        setStatus("error");
        setError(apiError(result.data) || `VNC check failed (HTTP ${result.response.status})`);
        return;
      }
      const data = result.data;
      if (data.available) {
        // Keep host/wsPort in the state shape for backwards compatibility but
        // the WebSocket URL is actually built below against same-origin.
        setVncInfo({ host: window.location.hostname, wsPort: data.wsPort || 6080 });
      } else {
        setStatus("error");
        setError(data.error || "No VNC server detected");
      }
    } catch (err) {
      setStatus("error");
      setError(err instanceof Error ? err.message : "VNC check failed");
    }
  }, [setupFetch, screen]);

  useEffect(() => {
    checkVnc();
  }, [checkVnc]);

  const getInputCanvas = useCallback(() => (
    canvasContainerRef.current?.querySelector("canvas") ?? null
  ), []);

  const focusVncSurface = useCallback(() => {
    const canvas = getInputCanvas();
    if (!canvas) return;

    canvas.tabIndex = 0;
    rfbRef.current?.focus();
    canvas.focus({ preventScroll: true });
  }, [getInputCanvas]);

  const releaseTrackedKeys = useCallback(() => {
    const pressedKeys = [...pressedKeysRef.current.values()];
    pressedKeysRef.current.clear();
    for (const key of pressedKeys) {
      rfbRef.current?.sendKey(key.keysym, key.code, false);
    }
  }, []);

  const releaseRemoteModifiers = useCallback(() => {
    for (const key of REMOTE_MODIFIER_RELEASES) {
      rfbRef.current?.sendKey(key.keysym, key.code, false);
    }
  }, []);

  const activateVncInput = useCallback(() => {
    // A picture only: nothing here may arm the keyboard forwarders.
    if (viewOnlyRef.current) return;
    if (!vncFocusedRef.current) {
      releaseRemoteModifiers();
    }
    vncFocusedRef.current = true;
    focusVncSurface();
  }, [focusVncSurface, releaseRemoteModifiers]);

  const deactivateVncInput = useCallback(() => {
    if (!vncFocusedRef.current) return;
    vncFocusedRef.current = false;
    releaseTrackedKeys();
    releaseRemoteModifiers();
    rfbRef.current?.blur();
  }, [releaseRemoteModifiers, releaseTrackedKeys]);

  useEffect(() => {
    if (!vncInfo || !canvasContainerRef.current) return;

    let rfb: InstanceType<typeof import("@novnc/novnc").default> | null = null;
    let canvas: HTMLCanvasElement | null = null;
    let handleContextMenu: ((event: Event) => void) | null = null;

    const connect = async () => {
      try {
        const { default: RFB } = await import("@novnc/novnc");
        // Same-origin WebSocket path: the production server proxies
        // /novnc-ws upgrades to 127.0.0.1:${vncInfo.wsPort} (websockify).
        // This keeps the flow working on the LAN, under HTTPS (no mixed
        // content), and through the Cloudflare tunnel (only port 80/443
        // exposed there).
        const wsProto = window.location.protocol === "https:" ? "wss" : "ws";
        const wsUrl = `${wsProto}://${window.location.host}/novnc-ws${screen ? `?screen=${encodeURIComponent(screen)}` : ""}`;
        rfb = new RFB(canvasContainerRef.current!, wsUrl, {
          credentials: { password: screenPasswordRef.current },
        });

        rfb.scaleViewport = true;
        rfb.resizeSession = false;
        rfb.clipViewport = false;
        rfb.showDotCursor = true;
        rfb.focusOnClick = !viewOnlyRef.current;
        rfb.viewOnly = viewOnlyRef.current;

        rfb.addEventListener("connect", () => {
          setStatus("connected");
          setError(null);
          focusVncSurface();

          canvas = getInputCanvas();
          handleContextMenu = (event: Event) => event.preventDefault();
          canvas?.addEventListener("contextmenu", handleContextMenu);
        });

        rfb.addEventListener("disconnect", (e: CustomEvent) => {
          setStatus("disconnected");
          deactivateVncInput();
          if (e.detail?.clean === false) setError("Connection lost unexpectedly");
        });

        // Remote → local: when the guest copies, the noVNC `clipboard`
        // event delivers a *Latin-1-mangled* payload (basic RFB ClientCutText
        // only supports ISO-8859-1, so Cyrillic / CJK / emoji arrive as
        // double-byte garbage like "Ð¾Ð¸Ñ"). We ignore that payload and use
        // the event purely as a change signal — then GET our own endpoint,
        // which reads the *real* UTF-8 selection from the guest X CLIPBOARD
        // via xclip. Same trick as the paste direction, in reverse.
        rfb.addEventListener("clipboard", () => {
          fetchRemoteClipboardRef.current?.();
        });

        rfbRef.current = rfb;
      } catch (err) {
        setStatus("error");
        setError(err instanceof Error ? err.message : "Failed to load noVNC");
      }
    };

    connect();

    return () => {
      if (canvas && handleContextMenu) {
        canvas.removeEventListener("contextmenu", handleContextMenu);
      }
      deactivateVncInput();
      if (rfb) {
        rfb.disconnect();
        rfbRef.current = null;
      }
    };
  }, [deactivateVncInput, focusVncSurface, getInputCanvas, screen, vncInfo]);

  useEffect(() => {
    if (status !== "connected") return;
    const container = canvasContainerRef.current;
    if (!container) return;

    const chromeWindow = container.closest('[class*="chrome-window"]') || container.parentElement?.parentElement;
    const interactionHost = container.closest("[data-chrome-window-content]") ?? container.parentElement;

    const onFocusIn = () => {
      if (pasteOpenRef.current) return;
      activateVncInput();
    };

    const onWheelCapture = (event: WheelEvent) => {
      if (pasteOpenRef.current) return;
      const target = event.target as Node | null;
      if (!target || !container.contains(target)) return;
      activateVncInput();
      event.preventDefault();
    };

    const onFocusOut = (e: PointerEvent | MouseEvent) => {
      if (pasteOpenRef.current) return;
      const target = e.target as Node | null;
      if (!target) return;
      if (chromeWindow?.contains(target)) return;
      if (container.contains(target)) return;
      deactivateVncInput();
    };

    // Local → remote: the `paste` event only fires on editable elements,
    // and the VNC canvas is not editable — so we listen for Ctrl/Cmd+V
    // directly. We push the host clipboard into the guest's X CLIPBOARD
    // via the /setup-api/vnc/clipboard endpoint (xclip), then forward
    // Ctrl+V to the guest so Chromium pastes from the freshly-updated
    // CLIPBOARD. Going through xclip avoids the basic-RFB Latin-1
    // limitation that mangles Cyrillic / CJK / emoji.
    //
    // navigator.clipboard.readText() requires a secure context. On LAN-
    // served HTTP the browser rejects the read — we fall back to opening
    // the paste modal so the user can paste into a textarea (which works
    // on any origin) and submit from there.
    const onKeyDown = (event: KeyboardEvent) => {
      if (pasteOpenRef.current) return;
      if (!vncFocusedRef.current) return;
      const isPasteShortcut =
        (event.ctrlKey || event.metaKey) &&
        !event.shiftKey &&
        !event.altKey &&
        event.key.toLowerCase() === "v";
      // An extra screen has no paste bridge: the shortcut reaches its own clipboard.
      if (!isPasteShortcut || screen) return;
      event.preventDefault();
      event.stopPropagation();
      if (!navigator.clipboard?.readText) {
        openPasteModalRef.current?.();
        return;
      }
      navigator.clipboard
        .readText()
        .then((text) => {
          if (!text) return;
          void writeAndPasteRef.current?.(text);
        })
        .catch(() => {
          // Non-secure origin / permission denied — fall back to the modal.
          openPasteModalRef.current?.();
        });
    };

    container.addEventListener("mousedown", onFocusIn, true);
    container.addEventListener("pointerdown", onFocusIn, true);
    container.addEventListener("mouseenter", onFocusIn);
    container.addEventListener("focusin", onFocusIn);
    container.addEventListener("wheel", onWheelCapture, { capture: true, passive: false });
    container.addEventListener("keydown", onKeyDown, true);
    document.addEventListener("mousedown", onFocusOut, true);
    document.addEventListener("pointerdown", onFocusOut, true);
    window.addEventListener("blur", deactivateVncInput);

    // ChromeWindow disables pointer events on its content host during drag/resize.
    // Re-focus the VNC canvas as soon as the content host becomes interactive again.
    const observer = interactionHost ? new MutationObserver(() => {
      if (pasteOpenRef.current) return;
      if (interactionHost instanceof HTMLElement && interactionHost.style.pointerEvents !== "none" && vncFocusedRef.current) {
        focusVncSurface();
      }
    }) : null;
    if (observer && interactionHost) {
      observer.observe(interactionHost, { attributes: true, attributeFilter: ["style"] });
    }

    activateVncInput();

    return () => {
      container.removeEventListener("mousedown", onFocusIn, true);
      container.removeEventListener("pointerdown", onFocusIn, true);
      container.removeEventListener("mouseenter", onFocusIn);
      container.removeEventListener("focusin", onFocusIn);
      container.removeEventListener("wheel", onWheelCapture, true);
      container.removeEventListener("keydown", onKeyDown, true);
      document.removeEventListener("mousedown", onFocusOut, true);
      document.removeEventListener("pointerdown", onFocusOut, true);
      window.removeEventListener("blur", deactivateVncInput);
      observer?.disconnect();
      deactivateVncInput();
    };
  }, [activateVncInput, deactivateVncInput, focusVncSurface, screen, status]);

  // Let noVNC handle keys directly on its canvas. If a keydown bubbles out to
  // the document anyway, focus has drifted or the browser never handed it to
  // noVNC, so we manually forward it. Printable and navigation keys are sent
  // as a full press+release on keydown so missing keyup events can't wedge the
  // remote keyboard state; only true modifiers stay held until keyup/blur.
  useEffect(() => {
    if (status !== "connected") return;

    const handleKeyDown = (e: KeyboardEvent) => {
      if (!vncFocusedRef.current || !rfbRef.current) return;
      if (viewOnlyRef.current) return;
      if (isEditableTarget(e.target)) return;

      if (!getInputCanvas()) return;
      if (e.defaultPrevented) return;

      const trackedKey = getTrackedVncKey(e);
      if (!trackedKey) return;

      const keyId = trackedKey.code || e.key;
      e.preventDefault();
      e.stopPropagation();

      if (trackedKey.code && REMOTE_MODIFIER_CODES.has(trackedKey.code)) {
        if (!e.repeat) pressedKeysRef.current.set(keyId, trackedKey);
        rfbRef.current.sendKey(trackedKey.keysym, trackedKey.code, true);
        return;
      }

      rfbRef.current.sendKey(trackedKey.keysym, trackedKey.code);
    };

    const handleKeyUp = (e: KeyboardEvent) => {
      if (!vncFocusedRef.current || !rfbRef.current) return;
      if (isEditableTarget(e.target)) return;

      const trackedKey = getTrackedVncKey(e);
      if (!trackedKey) return;

      const keyId = trackedKey.code || e.key;
      if (!pressedKeysRef.current.has(keyId)) return;

      pressedKeysRef.current.delete(keyId);
      rfbRef.current.sendKey(trackedKey.keysym, trackedKey.code, false);
      return;
    };

    const handleCanvasKeyUp = (e: KeyboardEvent) => {
      if (!vncFocusedRef.current || !rfbRef.current) return;
      if (isEditableTarget(e.target)) return;

      const inputCanvas = getInputCanvas();
      if (!inputCanvas || e.target !== inputCanvas) return;

      const trackedKey = getTrackedVncKey(e);
      if (!trackedKey) return;
      if (trackedKey.code && REMOTE_MODIFIER_CODES.has(trackedKey.code)) return;

      // Some browsers let noVNC consume keydown on the canvas but lose the
      // matching keyup as focus shifts around the surrounding window chrome.
      // A redundant non-modifier release is harmless and prevents sticky keys.
      rfbRef.current.sendKey(trackedKey.keysym, trackedKey.code, false);
    };

    document.addEventListener("keydown", handleKeyDown);
    document.addEventListener("keyup", handleKeyUp, true);
    document.addEventListener("keyup", handleCanvasKeyUp, true);
    return () => {
      document.removeEventListener("keydown", handleKeyDown);
      document.removeEventListener("keyup", handleKeyUp, true);
      document.removeEventListener("keyup", handleCanvasKeyUp, true);
    };
  }, [getInputCanvas, status]);

  const handleReconnect = useCallback(() => {
    authExpiredRef.current = false;
    setAuthExpired(false);
    setStatus("connecting");
    setError(null);
    setVncInfo(null);
    checkVnc();
  }, [checkVnc]);

  const handleRepairAndReboot = useCallback(async () => {
    setRepairError(null);
    setRepairState("repairing");
    try {
      const result = await setupFetch<{ ok?: boolean; error?: string }>("/setup-api/install/run-step", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ step: "vnc_install" }),
      });
      if (!result) return;
      if (result.kind === "error" || !result.data.ok) {
        setRepairError(
          apiError(result.data) || `vnc_install failed (HTTP ${result.response.status})`,
        );
        setRepairState("failed");
        return;
      }
      // Repair succeeded — reboot so the freshly-installed services start
      // cleanly. /setup-api/system/power triggers `systemctl reboot` after
      // a 1.5s delay so the response reaches us first. Only flip into the
      // "rebooting" state once the request is accepted; a 4xx/5xx here
      // would otherwise leave the UI stuck on the rebooting spinner.
      try {
        const rebootResult = await setupFetch<{ error?: string }>("/setup-api/system/power", {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ action: "restart" }),
        });
        if (!rebootResult) return;
        if (rebootResult.kind === "error") {
          setRepairError(
            apiError(rebootResult.data)
              || `Reboot request failed (HTTP ${rebootResult.response.status})`,
          );
          setRepairState("failed");
          return;
        }
        setRepairState("rebooting");
      } catch {
        // The reboot itself severs the connection — treat transport errors
        // as a successful reboot trigger and let the user wait it out.
        setRepairState("rebooting");
      }
      // Once we're in the rebooting state, start polling /setup-api/vnc so
      // the panel auto-recovers when the device comes back. Without this
      // the UI would sit on the "Rebooting…" spinner indefinitely; the
      // user would have to reload the whole page to dismiss it.
      const start = Date.now();
      const TIMEOUT_MS = 5 * 60 * 1000;
      const POLL_INTERVAL_MS = 4_000;
      while (Date.now() - start < TIMEOUT_MS) {
        await new Promise((r) => setTimeout(r, POLL_INTERVAL_MS));
        try {
          const probe = await setupFetch<{ available?: boolean; wsPort?: number }>(
            "/setup-api/vnc",
            { cache: "no-store" },
          );
          if (!probe) return;
          if (probe.kind === "error") continue;
          const data = probe.data;
          if (data?.available) {
            setRepairState("idle");
            setRepairError(null);
            setVncInfo({ host: window.location.hostname, wsPort: data.wsPort || 6080 });
            setStatus("connecting");
            return;
          }
        } catch { /* device still rebooting, keep waiting */ }
      }
      setRepairError(t("vnc.rebootTimeout"));
      setRepairState("failed");
    } catch (err) {
      setRepairError(err instanceof Error ? err.message : "Repair request failed");
      setRepairState("failed");
    }
  }, [setupFetch, t]);

  const openPasteModal = useCallback(() => {
    setPasteText("");
    setPasteError(null);
    pasteOpenRef.current = true;
    setPasteOpen(true);
    // Stop the VNC-input handlers from grabbing focus back onto the canvas
    // while the textarea needs it for the user's Ctrl+V.
    deactivateVncInput();
    // Defer focus until the textarea mounts.
    requestAnimationFrame(() => pasteTextareaRef.current?.focus());
  }, [deactivateVncInput]);

  const closePasteModal = useCallback(() => {
    pasteOpenRef.current = false;
    setPasteOpen(false);
    setPasteText("");
    setPasteError(null);
    focusVncSurface();
  }, [focusVncSurface]);

  // Push `text` into the guest's X CLIPBOARD via xclip on the device, then
  // send a Ctrl+V keystroke so the focused window inside Chromium pastes
  // from the freshly-updated selection. xclip preserves UTF-8 (Cyrillic,
  // CJK, emoji); the basic-RFB clientCutText path mangles those.
  const writeAndPaste = useCallback(async (text: string): Promise<boolean> => {
    // View-only never sends the host's clipboard to the guest, whatever
    // shortcut asked — the screen is a picture and the paste is a write.
    if (viewOnlyRef.current || screen) return false;
    if (!text) return false;
    try {
      const result = await setupFetch<{ error?: string }>("/setup-api/vnc/clipboard", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ text }),
      });
      if (!result) return false;
      if (result.kind === "error") {
        setPasteError(
          apiError(result.data) || `Clipboard write failed (HTTP ${result.response.status})`,
        );
        return false;
      }
    } catch (err) {
      setPasteError(err instanceof Error ? err.message : "Clipboard write failed");
      return false;
    }
    const rfb = rfbRef.current;
    if (!rfb) return false;
    // XK_Control_L = 0xffe3, "v" lowercase = 0x76. press → press → release →
    // release pattern is what noVNC's own send-ctrl-alt-del helper uses.
    rfb.sendKey(0xffe3, "ControlLeft", true);
    rfb.sendKey(0x76, "KeyV", true);
    rfb.sendKey(0x76, "KeyV", false);
    rfb.sendKey(0xffe3, "ControlLeft", false);
    return true;
  }, [setupFetch, screen]);

  const sendPaste = useCallback(async () => {
    // Rapid Ctrl+Enter / double-click can re-enter this callback before the
    // `disabled` flag from setPasteBusy lands. Hard-guard so we never double-
    // post the clipboard or double-inject Ctrl+V into the focused field.
    if (pasteBusy) return;
    const text = pasteText;
    if (!text) return;
    setPasteBusy(true);
    setPasteError(null);
    let ok = false;
    try {
      ok = await writeAndPaste(text);
    } finally {
      setPasteBusy(false);
    }
    if (!ok) return;
    pasteOpenRef.current = false;
    setPasteOpen(false);
    setPasteText("");
    focusVncSurface();
  }, [focusVncSurface, pasteBusy, pasteText, writeAndPaste]);

  // Reads the *real* UTF-8 selection from the guest X CLIPBOARD via xclip,
  // ignoring the Latin-1-mangled payload that noVNC's `clipboard` event
  // delivers. Tries the modern Clipboard API first (HTTPS / localhost), and
  // falls back to the manual-copy toast on insecure origins.
  const fetchRemoteClipboard = useCallback(async () => {
    // The bridge reads the box's own display: an extra screen's copy is not on it.
    if (authExpiredRef.current || screen) return;
    if (remoteClipboardInflightRef.current) {
      // Another fetch is already in flight — record that we need a second
      // pass once it resolves so we don't miss the latest selection.
      remoteClipboardPendingRef.current = true;
      return;
    }
    remoteClipboardInflightRef.current = true;
    try {
      let text = "";
      try {
        const result = await setupFetch<{ text?: string }>(
          "/setup-api/vnc/clipboard",
          { cache: "no-store" },
        );
        if (!result) return;
        if (result.kind === "error") return;
        const body = result.data;
        text = typeof body.text === "string" ? body.text : "";
      } catch {
        return;
      }
      if (!text) return;
      const ok = await copyToClipboard(text);
      if (copyToastTimerRef.current) window.clearTimeout(copyToastTimerRef.current);
      // A copy that landed is silent, like Ctrl+C anywhere else. Only a refused
      // one shows the toast, whose Copy button is then how the text gets here.
      setCopyToast(ok ? null : { text, copied: false });
      if (!ok) copyToastTimerRef.current = window.setTimeout(() => setCopyToast(null), 30_000);
    } finally {
      remoteClipboardInflightRef.current = false;
      if (remoteClipboardPendingRef.current) {
        remoteClipboardPendingRef.current = false;
        // Re-run on next tick so React's scheduler gets a turn between calls.
        setTimeout(() => { void fetchRemoteClipboard(); }, 0);
      }
    }
  }, [setupFetch, screen]);

  // Keep the late-bound refs pointing at the current callbacks so the
  // Ctrl+V handler (in a useEffect closure declared earlier) can invoke
  // them without forcing the whole effect to re-subscribe.
  useEffect(() => {
    openPasteModalRef.current = openPasteModal;
    writeAndPasteRef.current = writeAndPaste;
    fetchRemoteClipboardRef.current = fetchRemoteClipboard;
  }, [openPasteModal, writeAndPaste, fetchRemoteClipboard]);

  // Manual-copy fallback for the toast — delegates to the shared helper in
  // `src/lib/clipboard.ts` which tries the async Clipboard API first and
  // falls back to a hidden-textarea `execCommand('copy')` (works on HTTP
  // because we're inside a real user-gesture event handler).
  const copyToastTextToHost = useCallback(async () => {
    if (!copyToast) return;
    const text = copyToast.text;
    const success = await copyToClipboard(text);
    if (copyToastTimerRef.current) window.clearTimeout(copyToastTimerRef.current);
    setCopyToast({ text, copied: success });
    copyToastTimerRef.current = window.setTimeout(() => setCopyToast(null), success ? 3_000 : 8_000);
  }, [copyToast]);

  const dismissCopyToast = useCallback(() => {
    if (copyToastTimerRef.current) window.clearTimeout(copyToastTimerRef.current);
    setCopyToast(null);
  }, []);

  // Cancel the toast auto-dismiss timer on unmount so it can't fire on an
  // unmounted component (React 18 makes this a no-op, but it's a dangling
  // handle either way).
  useEffect(() => () => {
    if (copyToastTimerRef.current) {
      window.clearTimeout(copyToastTimerRef.current);
      copyToastTimerRef.current = null;
    }
  }, []);

  if (status === "error" && !vncInfo) {
    const repairing = repairState === "repairing";
    const rebooting = repairState === "rebooting";
    const busy = repairing || rebooting;
    return (
      <div className="flex flex-col items-center justify-center h-full bg-black text-white/70 gap-4 p-8">
        <span className="material-symbols-rounded text-red-400" style={{ fontSize: 48 }}>error</span>
        <p className="text-sm text-center max-w-md">{error}</p>
        {repairError && (
          <p
            role="alert"
            aria-atomic="true"
            className="text-xs text-red-400/80 text-center max-w-md whitespace-pre-wrap"
          >
            {repairError}
          </p>
        )}
        {authExpired ? (
          <button
            type="button"
            onClick={() => window.location.reload()}
            className="px-4 py-2 btn-gradient rounded-lg text-sm text-white cursor-pointer"
          >
            {t("vnc.refreshSignIn")}
          </button>
        ) : rebooting ? (
          <div className="flex flex-col items-center gap-2 mt-2">
            <span className="material-symbols-rounded animate-spin text-orange-400" style={{ fontSize: 28 }}>progress_activity</span>
            <p className="text-sm text-white/80">{t("vnc.rebooting")}</p>
          </div>
        ) : repairing ? (
          <div className="flex flex-col items-center gap-2 mt-2">
            <span className="material-symbols-rounded animate-spin text-orange-400" style={{ fontSize: 28 }}>progress_activity</span>
            <p className="text-sm text-white/80">{t("vnc.repairing")}</p>
          </div>
        ) : (
          <div className="flex flex-wrap items-center justify-center gap-2 mt-2">
            <button
              onClick={handleReconnect}
              disabled={busy}
              className="px-4 py-2 rounded-lg text-sm text-white/90 bg-white/10 hover:bg-white/15 disabled:opacity-50 cursor-pointer"
            >
              {t("vnc.retryConnection")}
            </button>
            {!screen && (
              <button
                onClick={handleRepairAndReboot}
                disabled={busy}
                className="px-4 py-2 btn-gradient rounded-lg text-sm text-white transition-colors cursor-pointer disabled:opacity-50 flex items-center gap-2"
                title={t("vnc.repairTitle")}
              >
                <span className="material-symbols-rounded" style={{ fontSize: 16 }}>build</span>
                {t("vnc.repairButton")}
              </button>
            )}
          </div>
        )}
      </div>
    );
  }

  return (
    <div
      ref={canvasContainerRef}
      tabIndex={0}
      className="h-full overflow-hidden bg-black relative"
    >
      {status === "connected" && pasteButton === "overlay" && !viewOnly && !screen && (
        <button
          type="button"
          onClick={openPasteModal}
          title={t("vnc.pasteToRemote")}
          className="absolute top-3 right-3 z-20 flex items-center gap-1.5 px-3 py-1.5 rounded-lg text-xs font-medium text-white/90 bg-black/60 hover:bg-black/80 backdrop-blur-sm border border-white/10 transition-colors cursor-pointer"
        >
          <span className="material-symbols-rounded" style={{ fontSize: 16 }}>content_paste</span>
          {t("vnc.pasteToRemote")}
        </button>
      )}
      {pasteOpen && (
        <div className="absolute inset-0 z-30 flex items-center justify-center bg-black/60 backdrop-blur-sm" onClick={closePasteModal}>
          <div
            role="dialog"
            aria-modal="true"
            aria-labelledby="vnc-paste-dialog-title"
            aria-describedby="vnc-paste-dialog-desc"
            className="w-full max-w-md rounded-2xl border border-white/10 bg-[var(--bg-deep)] p-5 shadow-xl"
            onClick={(e) => e.stopPropagation()}
          >
            <h3 id="vnc-paste-dialog-title" className="text-sm font-semibold text-white mb-1">{t("vnc.pasteToRemote")}</h3>
            <p id="vnc-paste-dialog-desc" className="text-xs text-white/50 mb-3">{t("vnc.pasteHelp")}</p>
            <textarea
              ref={pasteTextareaRef}
              value={pasteText}
              onChange={(e) => setPasteText(e.target.value)}
              onKeyDown={(e) => {
                if (e.key === "Enter" && (e.ctrlKey || e.metaKey)) {
                  e.preventDefault();
                  sendPaste();
                } else if (e.key === "Escape") {
                  e.preventDefault();
                  closePasteModal();
                }
              }}
              rows={5}
              placeholder={t("vnc.pastePlaceholder")}
              aria-labelledby="vnc-paste-dialog-title"
              aria-describedby="vnc-paste-dialog-desc"
              className="w-full px-3 py-2 bg-white/[0.04] border border-white/10 rounded-lg text-sm text-white outline-none focus:border-orange-400/60 focus:bg-white/[0.06] placeholder-white/25 resize-y"
            />
            {pasteError && (
              <p role="alert" className="mt-2 text-xs text-red-400/90">{pasteError}</p>
            )}
            <div className="flex items-center justify-end gap-2 mt-4">
              <button
                type="button"
                onClick={closePasteModal}
                disabled={pasteBusy}
                className="px-3 py-1.5 rounded-lg text-xs font-medium text-white/70 bg-white/5 hover:bg-white/10 border border-white/10 cursor-pointer disabled:opacity-50"
              >
                {t("cancel")}
              </button>
              <button
                type="button"
                onClick={sendPaste}
                disabled={pasteText.length === 0 || pasteBusy}
                className="px-4 py-1.5 rounded-lg text-xs font-medium text-white bg-[#fe6e00] hover:bg-[#ff8b1a] disabled:opacity-30 cursor-pointer flex items-center gap-1.5"
              >
                {pasteBusy && (
                  <span className="material-symbols-rounded animate-spin" style={{ fontSize: 14 }}>progress_activity</span>
                )}
                {t("vnc.sendPaste")}
              </button>
            </div>
          </div>
        </div>
      )}
      {copyToast && status === "connected" && (
        <div
          role="status"
          aria-live="polite"
          aria-atomic="true"
          className="absolute top-3 right-3 z-30 flex items-start gap-2 p-3 rounded-lg bg-black/85 backdrop-blur-sm border border-white/15 shadow-xl max-w-xs"
        >
          <span className="material-symbols-rounded text-orange-300 mt-0.5" style={{ fontSize: 18 }}>content_copy</span>
          <div className="flex-1 min-w-0">
            <p className="text-xs font-semibold text-white mb-1">
              {copyToast.copied ? t("copied") : t("vnc.copyToast.fromRemote")}
            </p>
            <p
              className="text-[11px] text-white/60 break-all line-clamp-2"
              title={copyToast.text}
            >
              {copyToast.text.slice(0, 120)}
              {copyToast.text.length > 120 ? "…" : ""}
            </p>
            {!copyToast.copied && (
              <div className="flex items-center gap-2 mt-2">
                <button
                  type="button"
                  onClick={copyToastTextToHost}
                  className="px-2.5 py-1 rounded-md text-[11px] font-medium text-white bg-[#fe6e00] hover:bg-[#ff8b1a] cursor-pointer"
                >
                  {t("copy")}
                </button>
                <button
                  type="button"
                  onClick={dismissCopyToast}
                  className="px-2 py-1 rounded-md text-[11px] text-white/60 hover:text-white/90 cursor-pointer"
                  aria-label={t("vnc.dismiss")}
                >
                  ✕
                </button>
              </div>
            )}
          </div>
          {copyToast.copied && (
            <button
              type="button"
              onClick={dismissCopyToast}
              aria-label={t("vnc.dismiss")}
              className="text-white/50 hover:text-white/90 cursor-pointer"
            >
              <span className="material-symbols-rounded" style={{ fontSize: 16 }}>close</span>
            </button>
          )}
        </div>
      )}
      {(status === "connecting" || status === "disconnected") && (
        <div className="absolute inset-0 flex flex-col items-center justify-center text-white/50 gap-3 z-10">
          {status === "connecting" ? (
            <>
              <span className="material-symbols-rounded animate-spin" style={{ fontSize: 48 }}>progress_activity</span>
              <p className="text-sm">{t("vnc.connectingDesktop")}</p>
            </>
          ) : (
            <>
              <span className="material-symbols-rounded text-red-400" style={{ fontSize: 48 }}>link_off</span>
              <p className="text-sm">{error || t("vnc.disconnected")}</p>
              <button
                onClick={handleReconnect}
                className="mt-2 px-4 py-2 btn-gradient rounded-lg text-sm text-white cursor-pointer"
              >
                {t("vnc.reconnect")}
              </button>
            </>
          )}
        </div>
      )}
    </div>
  );
}
