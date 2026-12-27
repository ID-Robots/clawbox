"use client";

import { useCallback, useEffect, useRef, useState } from "react";
import { getTrackedVncKey, type TrackedKey } from "@/lib/vnc-keys";
import { fetchSetupJson, type SetupFetchOutcome } from "@/lib/fetch-setup-json";
import { loadViewer } from "./viewer";

type ConnectionStatus = "connecting" | "connected" | "disconnected" | "error";

/** Why there is no picture. `said` is the box's own English sentence, for whoever repairs it. */
export interface Trouble { why: "signedOut" | "notAllowed" | "silent" | "off" | "lost" | "viewer"; said?: string }

export type SetupFetch = <T>(input: RequestInfo | URL, init?: RequestInit) => Promise<SetupFetchOutcome<T> | null>;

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

export function apiError(data: unknown): string | undefined {
  if (!data || typeof data !== "object" || !("error" in data)) return undefined;
  return typeof data.error === "string" ? data.error : undefined;
}

/**
 * The box's screen (noVNC over our own `/novnc-ws`): the connection, and every
 * key and click that has to reach the desktop on it and none that must not.
 * What the paste dialog and the copy notice do to it comes in through the refs.
 * `screen` is an extra screen to watch instead of the box's own (VNCApp).
 */
export function useScreen(viewOnly: boolean, screen?: string) {
  const canvasContainerRef = useRef<HTMLDivElement>(null);
  const rfbRef = useRef<InstanceType<typeof import("@novnc/novnc").default> | null>(null);
  const vncFocusedRef = useRef(false);
  const pressedKeysRef = useRef<Map<string, TrackedKey>>(new Map());
  const [status, setStatus] = useState<ConnectionStatus>("connecting");
  const [trouble, setTrouble] = useState<Trouble | null>(null);
  const [vncInfo, setVncInfo] = useState<{ host: string; wsPort: number } | null>(null);
  // An extra screen's VNC password, handed over by the gated route for this
  // picture only; the box's own screen has none.
  const screenPasswordRef = useRef("");
  // Mirrors the paste dialog so the focus/keyboard handlers (which live in effect
  // closures and can't see React state updates directly) can short-circuit
  // while it is open.
  const pasteOpenRef = useRef(false);
  const authExpiredRef = useRef(false);
  const [authExpired, setAuthExpired] = useState(false);
  // Late-bound refs so the Ctrl+V handler (which lives inside a useEffect
  // closure) can call what use-clipboard.ts makes. Filled in there.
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
  const writeAndPasteRef = useRef<((text: string) => Promise<boolean>) | null>(null);
  // Same trick for the noVNC `clipboard` event handler — it fires when the
  // guest copies, but the payload is Latin-1-mangled; we use the event as a
  // change signal and read the real UTF-8 via xclip on the server.
  const fetchRemoteClipboardRef = useRef<(() => Promise<void>) | null>(null);

  const handleAuthExpired = useCallback(() => {
    if (authExpiredRef.current) return;
    authExpiredRef.current = true;
    setAuthExpired(true);
    setVncInfo(null);
    setStatus("error");
    setTrouble({ why: "signedOut" });
  }, []);

  // Fetch a setup endpoint and fold in expired-session handling: on an expired
  // session, show the auth-expired screen and return null so callers can bail
  // with their own return value; otherwise return the resolved outcome. An
  // answer that came too late (`late`) says nothing of the session of now.
  const setupFetch = useCallback(
    async <T,>(
      input: RequestInfo | URL,
      init?: RequestInit,
      late?: () => boolean,
    ): Promise<SetupFetchOutcome<T> | null> => {
      const result = await fetchSetupJson<T>(input, init);
      if (result.kind === "auth-expired") {
        if (!late?.()) handleAuthExpired();
        return null;
      }
      return result;
    },
    [handleAuthExpired],
  );

  // The check whose answer counts: a retry can start while the one before is still out.
  const checkRef = useRef(0);
  const checkVnc = useCallback(async () => {
    const mine = ++checkRef.current;
    const overtaken = () => mine !== checkRef.current;
    try {
      if (screen) {
        // An extra screen has no websockify of its own to check: the server
        // bridges it. What it needs first is its password, if it has one.
        const creds = await setupFetch<{ password?: string | null }>("/setup-api/vnc/screens/password", {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ screen }),
        }, overtaken);
        if (!creds || overtaken()) return;
        if (creds.kind === "error") {
          setStatus("error");
          setTrouble({ why: creds.response.status === 403 ? "notAllowed" : "silent", said: apiError(creds.data) || `VNC check failed (HTTP ${creds.response.status})` });
          return;
        }
        screenPasswordRef.current = creds.data.password ?? "";
        setVncInfo({ host: window.location.hostname, wsPort: 0 });
        return;
      }
      const result = await setupFetch<{ available?: boolean; wsPort?: number; error?: string }>(
        "/setup-api/vnc", undefined, overtaken,
      );
      if (!result || overtaken()) return;
      if (result.kind === "error") {
        setStatus("error");
        setTrouble({ why: result.response.status === 403 ? "notAllowed" : "silent", said: apiError(result.data) || `VNC check failed (HTTP ${result.response.status})` });
        return;
      }
      const data = result.data;
      if (data.available) {
        // Keep host/wsPort in the state shape for backwards compatibility but
        // the WebSocket URL is actually built below against same-origin.
        setVncInfo({ host: window.location.hostname, wsPort: data.wsPort || 6080 });
      } else {
        setStatus("error");
        setTrouble({ why: "off", said: data.error });
      }
    } catch (err) {
      if (overtaken()) return;
      setStatus("error");
      setTrouble({ why: "silent", said: err instanceof Error ? err.message : undefined });
    }
  }, [setupFetch, screen]);

  useEffect(() => {
    void (async () => { await checkVnc(); })();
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
    // Set when a newer connection takes over. Without it a viewer that was
    // still loading was drawn all the same: two pictures in one window, each
    // pulling the focus back from the other until the stack ran out.
    let replaced = false;

    const connect = async () => {
      try {
        const RFB = await loadViewer();
        if (replaced) return;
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

        // What is left beside the picture is the ground it stands on, not noVNC's own grey.
        rfb.background = "var(--k-picture)";
        rfb.scaleViewport = true;
        rfb.resizeSession = false;
        rfb.clipViewport = false;
        rfb.showDotCursor = true;
        rfb.focusOnClick = !viewOnlyRef.current;
        rfb.viewOnly = viewOnlyRef.current;

        rfb.addEventListener("connect", () => {
          setStatus("connected");
          setTrouble(null);
          focusVncSurface();

          canvas = getInputCanvas();
          handleContextMenu = (event: Event) => event.preventDefault();
          canvas?.addEventListener("contextmenu", handleContextMenu);
        });

        rfb.addEventListener("disconnect", (e: CustomEvent) => {
          // The goodbye of the old connection is no news about the new one.
          if (replaced) return;
          setStatus("disconnected");
          deactivateVncInput();
          if (e.detail?.clean === false) setTrouble({ why: "lost" });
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
        if (replaced) return;
        setStatus("error");
        setTrouble({ why: "viewer", said: err instanceof Error ? err.message : undefined });
      }
    };

    connect();

    return () => {
      replaced = true;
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
      if (viewOnlyRef.current || pasteOpenRef.current) return;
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

  const reconnect = useCallback(() => {
    authExpiredRef.current = false;
    setAuthExpired(false);
    setStatus("connecting");
    setTrouble(null);
    setVncInfo(null);
    void checkVnc();
  }, [checkVnc]);

  /** The box answered again (after a repair): draw it. */
  const found = useCallback((wsPort: number | undefined) => {
    setVncInfo({ host: window.location.hostname, wsPort: wsPort || 6080 });
    setStatus("connecting");
  }, []);

  return {
    screen, canvasContainerRef, rfbRef, viewOnlyRef, pasteOpenRef, authExpiredRef, openPasteModalRef, writeAndPasteRef, fetchRemoteClipboardRef,
    status, trouble, vncInfo, authExpired, setupFetch, focusVncSurface, deactivateVncInput, reconnect, found,
  };
}

export type ScreenLink = ReturnType<typeof useScreen>;
