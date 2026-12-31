"use client";

import { useEffect, useReducer, useRef, useState, useSyncExternalStore } from "react";
import { CALL_ERROR_TEXTS } from "@/components/CallParts";
import { isCallLineTaken, isCallPaused, watchCallLine } from "@/lib/call/call-state";
import { listenForPhrase, setWakePage, switchWakeWord, useWakePage, WAKE_COOLDOWN_MS, type WakeListening } from "@/lib/call/wake-listen";
import { useTr } from "@/lib/i18n-floor";
import { CALL_REQUEST_EVENT } from "@/lib/ui-events";
import { DESKTOP_LAYERS } from "@/lib/window-snap";

/** A call has the microphone. One that is paused has none, and the phrase goes on with it. */
const isCallHearing = () => isCallLineTaken() && !isCallPaused();

/** What went wrong may be over by then: the box was restarting. */
const RETRY_MS = 60_000;

const TROUBLE: Partial<Record<WakeListening, readonly [key: string, english: string]>> = {
  insecure: CALL_ERROR_TEXTS.insecure,
  denied: CALL_ERROR_TEXTS.mic_denied,
  no_mic: ["call.wake.noMic", "No microphone was found. A ClawBox has none of its own: connect a USB microphone."],
  failed: ["call.wake.failed", "Listening could not start. ClawBox tries again in a minute."],
};

/** Why this browser is not listening although it should, or null. */
export function useWakeTrouble(): string | null {
  const tr = useTr();
  const { on, listening } = useWakePage();
  const text = TROUBLE[listening];
  return on && text ? tr(...text) : null;
}

const GLYPH: React.CSSProperties = { fontSize: 18, flexShrink: 0 };
// Over a call that could not start as well: the microphone is on again behind it.
const SIGN: React.CSSProperties = {
  zIndex: DESKTOP_LAYERS.overlay + 1, maxWidth: "min(420px, calc(100vw - 24px))", minHeight: 34, padding: "6px 12px",
  borderRadius: 17, border: "1px solid rgba(255,255,255,0.14)", background: "rgba(23,32,48,0.92)", boxShadow: "0 6px 20px rgba(0,0,0,0.35)",
  fontSize: 13, lineHeight: 1.35, textAlign: "left", cursor: "pointer",
};

/**
 * The desktop's side of the wake phrase: it listens while the owner has that
 * switched on in this browser and no call is up, asks the chat to call when
 * the phrase is said, and shows for as long as the microphone is on that it
 * is. A tap on that sign switches it off.
 */
export default function WakeWord() {
  const tr = useTr();
  const { on, listening, phrase } = useWakePage();
  const trouble = useWakeTrouble();
  const taken = useSyncExternalStore(watchCallLine, isCallHearing, () => false);
  const [resting, setResting] = useState(false);
  const [attempt, retry] = useReducer((n: number) => n + 1, 0);
  /** The press on the sign is the one the browser waited for: it starts the listening and does not switch it off. */
  const starts = useRef(false);
  const onPress = () => { starts.current = listening === "press"; };

  const listen = on && !taken && !resting;
  useEffect(() => {
    if (!listen) return;
    const over = new AbortController();
    void listenForPhrase(over.signal, (heard) => {
      setWakePage({ heard });
      setResting(true);
      window.dispatchEvent(new Event(CALL_REQUEST_EVENT));
    });
    return () => {
      over.abort();
      setWakePage({ listening: "off" });
    };
  }, [listen, attempt]);

  useEffect(() => {
    if (!resting) return;
    const timer = setTimeout(() => setResting(false), WAKE_COOLDOWN_MS);
    return () => clearTimeout(timer);
  }, [resting]);

  useEffect(() => {
    if (listening === "failed") {
      const timer = setTimeout(retry, RETRY_MS);
      return () => clearTimeout(timer);
    }
    if (listening === "denied") {
      const over = new AbortController();
      // Allowed in the browser after all. One that does not tell needs the switch, or a reload.
      navigator.permissions?.query({ name: "microphone" }).then((allowed) => allowed.addEventListener("change", retry, { signal: over.signal }), () => {});
      return () => over.abort();
    }
    if (listening !== "no_mic") return;
    navigator.mediaDevices.addEventListener("devicechange", retry);
    return () => navigator.mediaDevices.removeEventListener("devicechange", retry);
  }, [listening]);

  if (!on || listening === "off" || listening === "starting") return null;
  const said = trouble ?? (listening === "press"
    ? tr("call.wake.press", "Click anywhere, and ClawBox listens for “{phrase}”", { phrase })
    : tr("call.wake.listening", "Listening for “{phrase}”", { phrase }));
  // Waiting for a press, a tap on the sign starts the listening, so the sign does not offer to stop it.
  const stop = listening === "press" ? null : tr("call.wake.stop", "Stop listening");
  return (
    <button
      type="button"
      onPointerDown={onPress}
      onKeyDown={onPress}
      onClick={() => { if (!starts.current) switchWakeWord(false); starts.current = false; }}
      title={stop ?? undefined}
      aria-label={stop ? `${said}. ${stop}` : said}
      data-testid="wake-word-sign"
      data-state={listening}
      // Above the shelf; on a phone, where the composer is there, at the top.
      className="fixed inset-x-0 bottom-[66px] mx-auto flex w-fit items-center gap-2 max-md:bottom-auto max-md:top-2.5"
      style={{ ...SIGN, color: trouble || listening === "press" ? "#fbbf24" : "#fff" }}
    >
      <span className="material-symbols-rounded" aria-hidden="true" style={GLYPH}>{trouble ? "mic_off" : "mic"}</span>
      <span style={{ minWidth: 0 }}>{said}</span>
      {stop && <span className="material-symbols-rounded" aria-hidden="true" style={GLYPH}>close</span>}
    </button>
  );
}
