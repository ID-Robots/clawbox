"use client";

import { useCallback, useEffect, useRef, useState } from "react";
import { useT } from "@/lib/i18n";
import { copyToClipboard } from "@/lib/clipboard";
import { apiError, type ScreenLink } from "./use-screen";

/** Text carried to the box's screen (a dialog, or Ctrl+V over the picture) and back from it. */
export function useClipboard({ screen, rfbRef, viewOnlyRef, pasteOpenRef, authExpiredRef, openPasteModalRef, writeAndPasteRef, fetchRemoteClipboardRef, setupFetch, focusVncSurface, deactivateVncInput }: ScreenLink) {
  const { t } = useT();
  const [pasteOpen, setPasteOpen] = useState(false);
  const [pasteText, setPasteText] = useState("");
  const [pasteBusy, setPasteBusy] = useState(false);
  const [pasteError, setPasteError] = useState<string | null>(null);

  // Notice surfaced when the guest copies but the host clipboard API was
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

  const openPasteModal = useCallback(() => {
    setPasteText("");
    setPasteError(null);
    pasteOpenRef.current = true;
    setPasteOpen(true);
    // Stop the VNC-input handlers from grabbing focus back onto the canvas
    // while the textarea needs it for the user's Ctrl+V.
    deactivateVncInput();
  }, [deactivateVncInput, pasteOpenRef]);

  const closePasteModal = useCallback(() => {
    pasteOpenRef.current = false;
    setPasteOpen(false);
    setPasteText("");
    setPasteError(null);
    focusVncSurface();
  }, [focusVncSurface, pasteOpenRef]);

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
    if (!rfb) {
      setPasteError(t("vnc.pasteNoScreen"));
      return false;
    }
    // XK_Control_L = 0xffe3, "v" lowercase = 0x76. press → press → release →
    // release pattern is what noVNC's own send-ctrl-alt-del helper uses.
    rfb.sendKey(0xffe3, "ControlLeft", true);
    rfb.sendKey(0x76, "KeyV", true);
    rfb.sendKey(0x76, "KeyV", false);
    rfb.sendKey(0xffe3, "ControlLeft", false);
    return true;
  }, [rfbRef, screen, setupFetch, t, viewOnlyRef]);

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
  }, [focusVncSurface, pasteBusy, pasteOpenRef, pasteText, writeAndPaste]);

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
  }, [authExpiredRef, screen, setupFetch]);

  // Keep the late-bound refs pointing at the current callbacks so the
  // Ctrl+V handler (in a useEffect closure declared earlier) can invoke
  // them without forcing the whole effect to re-subscribe.
  useEffect(() => {
    openPasteModalRef.current = openPasteModal;
    writeAndPasteRef.current = writeAndPaste;
    fetchRemoteClipboardRef.current = fetchRemoteClipboard;
  }, [openPasteModal, writeAndPaste, fetchRemoteClipboard, openPasteModalRef, writeAndPasteRef, fetchRemoteClipboardRef]);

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

  return { pasteOpen, pasteText, setPasteText, pasteBusy, pasteError, openPasteModal, closePasteModal, sendPaste, copyToast, copyToastTextToHost, dismissCopyToast };
}
