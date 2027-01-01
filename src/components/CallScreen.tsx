"use client";

import { useEffect, useRef, useState } from "react";
import { createPortal } from "react-dom";
import {
  CallAbout,
  CallCrab,
  CallCrabButton,
  CallHint,
  CallLastMinute,
  CallMotion,
  CallPauseButton,
  CallRoundButton,
  CallShareButton,
  CallSharing,
  CallTimer,
  CloseIcon,
  HangUpIcon,
  MicIcon,
  ShrinkIcon,
  SpeakerIcon,
  useCallFailureText,
  useCallStatus,
  useCallTimeLeft,
  type CallViewProps,
} from "@/components/CallParts";
import { useModalDialog } from "@/hooks/useModalDialog";
import { isCallLive } from "@/lib/call/call-state";
import { useTr } from "@/lib/i18n-floor";
import { DESKTOP_LAYERS } from "@/lib/window-snap";

/**
 * The Speaker button exists only where the browser can really send the sound
 * somewhere else: it has `setSinkId` and names a second output. Anywhere else
 * the button would do nothing, so there is none.
 */
function useSpeaker(output: () => HTMLAudioElement | null, ready: boolean) {
  const [speakerId, setSpeakerId] = useState<string | null>(null);
  const [on, setOn] = useState(false);
  useEffect(() => {
    if (!ready || typeof HTMLMediaElement === "undefined" || !("setSinkId" in HTMLMediaElement.prototype)) return;
    let gone = false;
    navigator.mediaDevices?.enumerateDevices?.().then((devices) => {
      if (gone) return;
      const others = devices.filter((d) => d.kind === "audiooutput" && d.deviceId && d.deviceId !== "default" && d.deviceId !== "communications");
      const speaker = others.find((d) => /speaker/i.test(d.label) && !/ear/i.test(d.label)) ?? null;
      setSpeakerId(speaker && others.length > 1 ? speaker.deviceId : null);
    }).catch(() => { /* no list, no button */ });
    // The next call has a sound element of its own, on the default output.
    return () => { gone = true; setOn(false); };
  }, [ready]);
  const toggle = async () => {
    const element = output() as (HTMLAudioElement & { setSinkId?: (id: string) => Promise<void> }) | null;
    if (!element?.setSinkId || !speakerId) return;
    try {
      await element.setSinkId(on ? "" : speakerId);
      setOn(!on);
    } catch { /* unplugged meanwhile: the sound stays where it is */ }
  };
  return { available: speakerId !== null, on, toggle };
}

const LAYER: React.CSSProperties = { position: "fixed", zIndex: DESKTOP_LAYERS.overlay };
const BAR: React.CSSProperties = {
  ...LAYER,
  top: "calc(env(safe-area-inset-top, 0px) + 58px)", left: 10, right: 10,
  display: "flex", alignItems: "center", gap: 10, padding: "8px 10px 8px 12px", borderRadius: 16,
  background: "linear-gradient(100deg, #7c2d12 0%, var(--q-call, #1e2939) 55%, #134e4a 100%)",
  border: "1px solid rgba(255,255,255,0.14)", boxShadow: "0 8px 28px rgba(0,0,0,0.45)", color: "#fff",
};

/** What a conversation leaves free above its first line while the bar hangs there, and what a shared screen adds to it. */
export const CALL_BAR_SPACE = 50;
export const CALL_BAR_SHARING_SPACE = 54;

/** A call on a phone: the whole screen, or a bar over the chat while minimised. */
export default function CallScreen({ call, name }: CallViewProps) {
  const tr = useTr();
  const status = useCallStatus(call);
  const timeLeft = useCallTimeLeft(call);
  const { state } = call;
  const live = isCallLive(state.phase);
  const paused = state.phase === "paused";
  const speaker = useSpeaker(call.output, live && state.phase !== "connecting");
  const up = state.phase !== "idle";
  const full = up && !state.minimised;
  const openerRef = useRef<Element | null>(null);
  const restoreRef = useRef<HTMLButtonElement>(null);
  // Before the dialog below moves the focus.
  useEffect(() => { if (up) openerRef.current = document.activeElement; }, [up]);
  // Escape does nothing here: a call is hung up on purpose or not at all.
  const screenRef = useModalDialog({ open: full, onClose: () => {} });
  useEffect(() => {
    // Focus moves onto the call, not onto a button: Space then still means
    // "interrupt", and a screen reader starts at the call's name.
    if (full) { screenRef.current?.focus({ preventScroll: true }); return; }
    // The dialog gave it back, unless what had it could not take it: the Call
    // button waits while a call is up, and after a restore the bar is gone.
    if (document.activeElement !== document.body) return;
    if (openerRef.current instanceof HTMLElement) openerRef.current.focus({ preventScroll: true });
    if (document.activeElement === document.body) restoreRef.current?.focus({ preventScroll: true });
  }, [full, screenRef]);

  const errorText = useCallFailureText(call);

  if (state.phase === "idle") {
    if (!errorText) return null;
    return createPortal(
      <div role="alert" data-testid="call-failure" style={{ ...BAR, background: "var(--q-call, #1e2939)", alignItems: "flex-start" }}>
        <CallMotion />
        <p style={{ margin: 0, flex: 1, fontSize: 14, lineHeight: 1.45 }}>{errorText}</p>
        <button type="button" onClick={call.dismissFailure} aria-label={tr("call.close", "Close")} className="call-focus" data-testid="call-failure-close"
          style={{ width: 44, height: 44, margin: "-10px -8px -10px 0", border: "none", background: "none", color: "rgba(255,255,255,0.8)", display: "flex", alignItems: "center", justifyContent: "center", cursor: "pointer", flexShrink: 0 }}>
          <CloseIcon size={18} />
        </button>
      </div>,
      document.body,
    );
  }

  if (state.minimised) {
    return createPortal(
      <div key="bar" data-testid="call-bar" role="region" aria-label={tr("call.with", "Call with {name}", { name })} style={call.sharing ? { ...BAR, flexWrap: "wrap" } : BAR}>
        <CallMotion />
        <CallLastMinute call={call} />
        <button ref={restoreRef} type="button" onClick={() => call.setMinimised(false)} aria-label={tr("call.restore", "Back to the call")} className="call-focus" data-testid="call-restore"
          style={{ flex: 1, minWidth: 0, display: "flex", alignItems: "center", gap: 10, minHeight: 44, padding: 0, border: "none", background: "none", color: "inherit", textAlign: "left", cursor: "pointer" }}>
          <CallCrab call={call} size={36} />
          <span style={{ minWidth: 0, flex: 1 }}>
            <span style={{ display: "block", fontSize: 14, fontWeight: 600, overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap" }}>{name}</span>
            <span style={{ display: "flex", gap: 6, fontSize: 12.5, color: "rgba(255,255,255,0.8)" }}>
              <CallTimer state={state} />
              <span aria-hidden="true">·</span>
              <span role="status">{status}</span>
            </span>
          </span>
        </button>
        {paused ? <CallPauseButton call={call} size={44} icon={20} /> : (
          <CallRoundButton label={state.muted ? tr("call.unmute", "Unmute") : tr("call.mute", "Mute")} size={44} tone={state.muted ? "off" : "glass"} pressed={state.muted} onClick={call.toggleMute} testId="call-mute">
            <MicIcon size={20} off={state.muted} />
          </CallRoundButton>
        )}
        <CallRoundButton label={tr("call.end", "End")} size={44} tone="end" onClick={call.hangUp} testId="call-end">
          <HangUpIcon size={22} />
        </CallRoundButton>
        <CallSharing call={call} style={{ flexBasis: "100%" }} />
      </div>,
      document.body,
    );
  }

  return createPortal(
    <div
      key="screen"
      ref={screenRef}
      tabIndex={-1}
      role="dialog"
      aria-modal="true"
      aria-label={tr("call.with", "Call with {name}", { name })}
      data-testid="call-screen"
      data-phase={state.phase}
      style={{
        ...LAYER, inset: 0, overflow: "hidden", background: "var(--q-call-ground, #0f1a2b)", color: "#fff", outline: "none",
        display: "flex", flexDirection: "column", alignItems: "center",
        paddingBottom: "calc(env(safe-area-inset-bottom, 0px) + 44px)",
      }}
    >
      <CallMotion />
      <CallLastMinute call={call} />
      {/* Three soft lights in the box's own colours, drifting under the call.
          Gradients that fade by themselves, moved by transform alone: no blur
          filter, which a small GPU pays for on every frame. */}
      <div aria-hidden="true" style={{ position: "absolute", inset: 0 }}>
        <div className="call-drift" style={{ position: "absolute", inset: "-30% -40% 25% -40%", background: "radial-gradient(closest-side, rgba(234,88,12,0.62), rgba(234,88,12,0) 100%)", animation: "call-drift-a 17s ease-in-out infinite alternate" }} />
        <div className="call-drift" style={{ position: "absolute", inset: "35% -50% -30% -10%", background: "radial-gradient(closest-side, rgba(20,184,166,0.42), rgba(20,184,166,0) 100%)", animation: "call-drift-b 21s ease-in-out infinite alternate" }} />
        <div className="call-drift" style={{ position: "absolute", inset: "20% 10% -20% -60%", background: "radial-gradient(closest-side, rgba(37,99,235,0.34), rgba(37,99,235,0) 100%)", animation: "call-drift-a 26s ease-in-out infinite alternate-reverse" }} />
      </div>

      {live && (
        <button type="button" onClick={() => call.setMinimised(true)} aria-label={tr("call.minimise", "Minimise")} title={tr("call.minimise", "Minimise")} data-testid="call-minimise" className="call-focus"
          style={{ position: "absolute", zIndex: 1, top: "calc(env(safe-area-inset-top, 0px) + 20px)", left: 20, width: 48, height: 48, borderRadius: "50%", border: "none", background: "rgba(255,255,255,0.16)", color: "#fff", display: "flex", alignItems: "center", justifyContent: "center", cursor: "pointer" }}>
          <ShrinkIcon size={20} />
        </button>
      )}

      {/* On a short screen this part scrolls: the buttons under it never leave. */}
      <div data-testid="call-scroll" style={{ position: "relative", flex: "1 1 0", minHeight: 0, width: "100%", overflowX: "hidden", overflowY: "auto", display: "flex", flexDirection: "column", alignItems: "center", paddingTop: "calc(env(safe-area-inset-top, 0px) + 52px)" }}>
        <div style={{ flexShrink: 0, display: "flex", flexDirection: "column", alignItems: "center", gap: 14, padding: "0 28px", maxWidth: "100%" }}>
          <CallCrabButton call={call} name={name} size={118} />
          <h2 style={{ margin: 0, fontSize: 22, fontWeight: 600, maxWidth: "100%", overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap" }}>{name}</h2>
          <CallTimer state={state} style={{ fontSize: 40, fontWeight: 500, marginTop: 22, lineHeight: 1.1 }} />
          <p role="status" data-testid="call-status" style={{ margin: 0, minHeight: 24, fontSize: 17, color: "rgba(255,255,255,0.86)" }}>{status}</p>
          {timeLeft && <p data-testid="call-time-left" style={{ margin: "-6px 0 0", fontSize: 15, color: "rgba(255,255,255,0.7)" }}>{timeLeft}</p>}
          {live && <CallAbout call={call} style={{ marginTop: 10, fontSize: 17, textAlign: "center" }} />}
          {state.phase === "error" && errorText && (
            <p role="alert" data-testid="call-error" style={{ margin: 0, fontSize: 16, lineHeight: 1.5, textAlign: "center", background: "rgba(17,24,39,0.72)", borderRadius: 14, padding: "14px 18px" }}>{errorText}</p>
          )}
        </div>

        <div style={{ flex: "1 0 0" }} />

        <CallHint call={call} style={{ flexShrink: 0, margin: "0 28px 22px", fontSize: 14, textAlign: "center", color: "rgba(255,255,255,0.8)" }} />
      </div>
      <CallSharing call={call} style={{ position: "relative", flexShrink: 0, width: "calc(100% - 40px)", maxWidth: 420, marginBottom: 22, fontSize: 15 }} />
      {live && (
        <div style={{ position: "relative", flexShrink: 0, width: "100%", display: "grid", gridAutoFlow: "column", gridAutoColumns: "minmax(0, 116px)", justifyContent: "center" }}>
          {/* The buttons there are, in the middle as a group: columns of one width, 40 px between the
              buttons (less on a narrow phone), so no word under them moves anything. */}
          {speaker.available && (
            <CallRoundButton label={tr("call.speaker", "Speaker")} size={76} tone={speaker.on ? "on" : "glass"} pressed={speaker.on} showLabel onClick={() => void speaker.toggle()} testId="call-speaker">
              <SpeakerIcon size={30} />
            </CallRoundButton>
          )}
          <CallPauseButton call={call} size={76} icon={30} showLabel />
          <CallRoundButton label={tr("call.end", "End")} size={76} tone="end" showLabel onClick={call.hangUp} testId="call-end">
            <HangUpIcon size={36} />
          </CallRoundButton>
          <CallRoundButton label={state.muted ? tr("call.unmute", "Unmute") : tr("call.mute", "Mute")} size={76} tone={state.muted ? "off" : "glass"} pressed={state.muted} off={paused} showLabel onClick={call.toggleMute} testId="call-mute">
            <MicIcon size={30} off={state.muted} />
          </CallRoundButton>
          <CallShareButton call={call} size={76} icon={30} showLabel />
        </div>
      )}
      {state.phase === "error" && (
        <button type="button" onClick={call.dismissFailure} className="call-focus" data-testid="call-error-close"
          style={{ position: "relative", flexShrink: 0, minHeight: 48, padding: "0 28px", borderRadius: 24, border: "none", background: "rgba(255,255,255,0.16)", color: "#fff", fontSize: 16, cursor: "pointer" }}>
          {tr("call.close", "Close")}
        </button>
      )}
    </div>,
    document.body,
  );
}
