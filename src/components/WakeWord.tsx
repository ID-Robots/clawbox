"use client";

import { useEffect, useRef, useSyncExternalStore } from "react";
import { CALL_ERROR_TEXTS } from "@/components/CallParts";
import { isCallLineTaken, isCallPaused, watchCallLine } from "@/lib/call/call-state";
import { listenForPhrase, retryWakeWord, setWakePage, switchWakeWord, useWakePage, type WakeListening } from "@/lib/call/wake-listen";
import { useTr } from "@/lib/i18n-floor";
import { CALL_REQUEST_EVENT } from "@/lib/ui-events";
import { DESKTOP_LAYERS } from "@/lib/window-snap";

/** A call has the microphone. One that is paused has none, and the phrase goes on with it. */
const isCallHearing = () => isCallLineTaken() && !isCallPaused();

/** What went wrong may be over by then: the box was restarting. */
const RETRY_MS = 60_000;

export const WAKE_TROUBLE: Partial<Record<WakeListening, readonly [key: string, english: string]>> = {
  insecure: CALL_ERROR_TEXTS.insecure,
  denied: CALL_ERROR_TEXTS.mic_denied,
  no_mic: ["call.wake.noMic", "No microphone was found. A ClawBox has none of its own: connect a USB microphone."],
  mic_busy: ["call.wake.micBusy", "The microphone could not be opened. Another program may be using it."],
  silent: ["call.wake.silent", "No sound comes from the microphone. Check that it is switched on and not muted."],
  no_model: ["call.wake.noModel", "The files of this wake phrase are missing on this ClawBox, or damaged."],
  failed: ["call.wake.failed", "Listening could not start. ClawBox tries again in a minute."],
};

/** Why this browser is not listening although it should, or null. */
export function useWakeTrouble(): string | null {
  const tr = useTr();
  const { on, listening } = useWakePage();
  const text = WAKE_TROUBLE[listening];
  return on && text ? tr(...text) : null;
}

const GLYPH: React.CSSProperties = { fontSize: 18, flexShrink: 0 };
// Over a call that could not start as well: the microphone is on again behind it.
const PLACE: React.CSSProperties = { zIndex: DESKTOP_LAYERS.overlay + 1, maxWidth: "min(480px, calc(100vw - 24px))" };
const SIGN: React.CSSProperties = {
  maxWidth: 420, minHeight: 34, padding: "6px 12px",
  borderRadius: 17, border: "1px solid rgba(255,255,255,0.14)", background: "rgba(23,32,48,0.92)", boxShadow: "0 6px 20px rgba(0,0,0,0.35)",
  fontSize: 13, lineHeight: 1.35, textAlign: "left", cursor: "pointer",
};

/**
 * The desktop's side of the wake phrase: it listens while the owner has that
 * switched on in this browser and no call is up, asks the chat to call when
 * the phrase is said, and shows a microphone from the first sound that arrives
 * for as long as it is on. A tap on that sign switches it off. Which phrase it
 * is, the mascot says now and then (Mascot.tsx). Where it cannot listen the
 * sign says why, with a button to try again.
 *
 * On a `phone` the microphone stands in the bar at the bottom (`WakeStop`): a
 * sign over the page would cover an icon or an app's own buttons there.
 */
export default function WakeWord({ phone = false }: { phone?: boolean }) {
  const tr = useTr();
  const { on, listening, phrase, round } = useWakePage();
  const trouble = useWakeTrouble();
  const taken = useSyncExternalStore(watchCallLine, isCallHearing, () => false);
  const rest = useRef({ until: 0 });
  /** The press on the sign is the one the browser waited for: it starts the listening and does not switch it off. */
  const starts = useRef(false);
  const onPress = () => { starts.current = listening === "press"; };

  const listen = on && !taken;
  useEffect(() => {
    if (!listen) return;
    const over = new AbortController();
    void listenForPhrase(over.signal, (heard) => {
      setWakePage({ heard });
      window.dispatchEvent(new Event(CALL_REQUEST_EVENT));
    }, rest.current);
    return () => {
      over.abort();
      setWakePage({ listening: "off" });
    };
  }, [listen, round]);

  useEffect(() => {
    if (listening === "failed" || listening === "mic_busy" || listening === "silent" || listening === "no_model") {
      const timer = setTimeout(retryWakeWord, RETRY_MS);
      return () => clearTimeout(timer);
    }
    if (listening === "denied") {
      const over = new AbortController();
      // Allowed in the browser after all. One that does not tell needs the switch, or a reload.
      navigator.permissions?.query({ name: "microphone" }).then((allowed) => allowed.addEventListener("change", retryWakeWord, { signal: over.signal }), () => {});
      return () => over.abort();
    }
    if (listening !== "no_mic") return;
    navigator.mediaDevices.addEventListener("devicechange", retryWakeWord);
    return () => navigator.mediaDevices.removeEventListener("devicechange", retryWakeWord);
  }, [listening]);

  const listens = listening === "listening";
  if (!on || listening === "off" || listening === "starting" || (listens && phone)) return null;
  // Waiting for a press, a tap on the sign starts the listening, so the sign does not offer to stop it.
  const stop = listening === "press" ? null : tr("call.wake.stop", "Stop listening");
  const said = listens ? null : trouble ?? tr("call.wake.press", "Click anywhere, and ClawBox listens for “{phrase}”", { phrase });
  return (
    // Above the shelf; on a phone, where the composer is there, at the top.
    <div className="fixed inset-x-0 bottom-[66px] mx-auto flex w-fit items-center gap-1.5 max-md:bottom-auto max-md:top-2.5" style={PLACE}>
      <button
        type="button"
        onPointerDown={onPress}
        onKeyDown={onPress}
        // Left without a press, as with Tab: the next one is for what the sign says then.
        onBlur={() => { starts.current = false; }}
        onClick={() => { if (!starts.current) switchWakeWord(false); starts.current = false; }}
        title={stop ?? undefined}
        aria-label={[said, stop].filter(Boolean).join(". ")}
        data-testid="wake-word-sign"
        data-state={listening}
        className={`flex min-w-0 items-center justify-center gap-2 ${listens ? "h-[34px] w-[34px] pointer-coarse:h-11 pointer-coarse:w-11" : ""}`}
        style={{ ...SIGN, ...(listens ? { padding: 0, borderRadius: "50%", color: "#fff" } : { color: "#fbbf24" }) }}
      >
        <span className="material-symbols-rounded" aria-hidden="true" style={GLYPH}>{trouble ? "mic_off" : "mic"}</span>
        {said && <span style={{ minWidth: 0 }}>{said}</span>}
        {said && stop && <span className="material-symbols-rounded" aria-hidden="true" style={GLYPH}>close</span>}
      </button>
      {/* A page that is not secure stays one. */}
      {trouble && listening !== "insecure" && (
        <button type="button" onClick={retryWakeWord} data-testid="wake-word-retry" className="shrink-0 whitespace-nowrap" style={{ ...SIGN, fontWeight: 600, color: "#fff" }}>
          {tr("call.wake.again", "Try again")}
        </button>
      )}
    </div>
  );
}
