"use client";

import { useCallback, useEffect, useLayoutEffect, useRef, useState } from "react";
import { createPortal } from "react-dom";
import {
  CallAbout,
  CallCrab,
  CallCrabButton,
  CallHint,
  CallLastMinute,
  CallLouderButton,
  CallMotion,
  CallPauseButton,
  CallRoundButton,
  CallShareButton,
  CallSharing,
  CallTimer,
  CloseIcon,
  GrowIcon,
  HangUpIcon,
  MicIcon,
  ShrinkIcon,
  useCallFailureText,
  useCallStatus,
  useCallTimeLeft,
  type CallViewProps,
} from "@/components/CallParts";
import { useLouder } from "@/hooks/useLouder";
import { isCallLive } from "@/lib/call/call-state";
import { useTr } from "@/lib/i18n-floor";
import { DESKTOP_LAYERS } from "@/lib/window-snap";

const MARGIN = 16;
const WIDTH = 300;
/** The tallest the card gets: a simple call, with its hint and a shared screen. */
const ROOM = 285;

/**
 * The top right corner, unless a chat's header is there: its buttons stay in
 * reach. Then beside the chat, or under the header where a chat fills the page.
 */
function homePlace(): { right: number; top: number } {
  const corner = { right: MARGIN, top: MARGIN };
  for (const header of document.querySelectorAll('[data-testid="chat-header"], [data-testid="chatapp-header"], [data-testid="chat-header-strip"]')) {
    const box = header.getBoundingClientRect();
    if (!box.width || box.right <= window.innerWidth - WIDTH - MARGIN || box.top >= MARGIN + ROOM) continue;
    if (box.left >= WIDTH + 2 * MARGIN) return { right: window.innerWidth - box.left + MARGIN, top: MARGIN };
    return { right: MARGIN, top: box.bottom + MARGIN };
  }
  return corner;
}

/** Where the card is dragged to; null until it has been, and until then a resize finds its place anew. `shape` is what its size depends on. */
function useDraggable(shape: string) {
  const ref = useRef<HTMLDivElement>(null);
  const [home, setHome] = useState(homePlace);
  const [at, setAt] = useState<{ x: number; y: number } | null>(null);
  const onPointerDown = (event: React.PointerEvent) => {
    const el = ref.current;
    // A press on a control is that control's.
    if (!el || event.button !== 0 || (event.target as Element).closest("button")) return;
    const box = el.getBoundingClientRect();
    const grab = { x: event.clientX - box.left, y: event.clientY - box.top };
    const { pointerId } = event;
    el.setPointerCapture?.(pointerId);
    const move = (e: PointerEvent) => {
      if (e.pointerId !== pointerId) return;
      setAt({
        x: Math.min(Math.max(0, e.clientX - grab.x), Math.max(0, window.innerWidth - el.offsetWidth)),
        y: Math.min(Math.max(0, e.clientY - grab.y), Math.max(0, window.innerHeight - el.offsetHeight)),
      });
    };
    const drop = (e: PointerEvent) => {
      if (e.pointerId !== pointerId) return;
      el.removeEventListener("pointermove", move);
      el.removeEventListener("pointerup", drop);
      el.removeEventListener("pointercancel", drop);
    };
    el.addEventListener("pointermove", move);
    el.addEventListener("pointerup", drop);
    el.addEventListener("pointercancel", drop);
  };
  // A window made smaller, or a card grown at its edge, must not leave the card, and its End button, outside.
  const keepInside = useCallback(() => setAt((prev) => {
    const el = ref.current;
    if (!prev || !el) return prev;
    return {
      x: Math.min(prev.x, Math.max(0, window.innerWidth - el.offsetWidth)),
      y: Math.min(prev.y, Math.max(0, window.innerHeight - el.offsetHeight)),
    };
  }), []);
  useLayoutEffect(keepInside, [shape, keepInside]);
  useEffect(() => {
    const onResize = () => { setHome(homePlace()); keepInside(); };
    window.addEventListener("resize", onResize);
    return () => window.removeEventListener("resize", onResize);
  }, [keepInside]);
  const place: React.CSSProperties = at ? { left: at.x, top: at.y } : home;
  return { ref, onPointerDown, place };
}

const SMALL_BUTTON: React.CSSProperties = {
  width: 30, height: 30, borderRadius: 8, border: "none", background: "none", color: "rgba(255,255,255,0.7)",
  display: "flex", alignItems: "center", justifyContent: "center", cursor: "pointer", flexShrink: 0,
};

/** A call on the desktop: a small card that floats over it, and never holds up the chat underneath. */
export default function CallCard(props: CallViewProps) {
  // Mounted with the call, so each one looks for its place where the chat is by then.
  return props.call.state.phase === "idle" && !props.call.failure ? null : <Card {...props} />;
}

function Card({ call, name }: CallViewProps) {
  const tr = useTr();
  const status = useCallStatus(call);
  const timeLeft = useCallTimeLeft(call);
  const errorText = useCallFailureText(call);
  const { state } = call;
  const louder = useLouder(call);
  const { ref, onPointerDown, place } = useDraggable(`${state.phase} ${state.minimised} ${timeLeft !== null} ${call.pausesSoon} ${call.sharing}`);
  const live = isCallLive(state.phase);
  const paused = state.phase === "paused";

  const shell: React.CSSProperties = {
    position: "fixed", zIndex: DESKTOP_LAYERS.overlay, ...place,
    color: "#fff", border: "1px solid rgba(255,255,255,0.14)", boxShadow: "0 18px 50px rgba(0,0,0,0.5)",
    background: "radial-gradient(120% 130% at 0% 0%, rgba(234,88,12,0.38), rgba(234,88,12,0) 60%), radial-gradient(120% 130% at 100% 100%, rgba(20,184,166,0.28), rgba(20,184,166,0) 60%), var(--q-call, #172030)",
    cursor: "grab", touchAction: "none", userSelect: "none",
  };
  const mute = (size: number, icon: number) => (
    <CallRoundButton label={state.muted ? tr("call.unmute", "Unmute") : tr("call.mute", "Mute")} size={size} tone={state.muted ? "off" : "glass"} pressed={state.muted} off={paused} onClick={call.toggleMute} testId="call-mute">
      <MicIcon size={icon} off={state.muted} />
    </CallRoundButton>
  );
  const end = (size: number, icon: number) => (
    <CallRoundButton label={tr("call.end", "End")} size={size} tone="end" onClick={call.hangUp} testId="call-end">
      <HangUpIcon size={icon} />
    </CallRoundButton>
  );
  const label = tr("call.with", "Call with {name}", { name });

  if (live && state.minimised) {
    return createPortal(
      <div ref={ref} onPointerDown={onPointerDown} role="region" aria-label={label} data-testid="call-pill"
        style={{ ...shell, display: "flex", flexWrap: call.sharing ? "wrap" : undefined, alignItems: "center", gap: 10, padding: "6px 8px 6px 10px", borderRadius: call.sharing ? 20 : 999, maxWidth: 340, ...(call.sharing ? { width: 340, boxSizing: "border-box" } : {}) }}>
        <CallMotion />
        <CallLastMinute call={call} />
        <CallCrab call={call} size={30} />
        <span style={{ fontSize: 13, fontWeight: 600, minWidth: 0, flex: call.sharing ? 1 : undefined, overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap" }}>{name}</span>
        {paused || call.pausesSoon
          ? <span aria-hidden="true" data-testid="call-pill-paused" style={{ fontSize: 13, color: "rgba(255,255,255,0.85)", whiteSpace: "nowrap" }}>{status}</span>
          : <CallTimer state={state} style={{ fontSize: 13, color: "rgba(255,255,255,0.85)" }} />}
        <span role="status" style={{ position: "absolute", width: 1, height: 1, overflow: "hidden", clipPath: "inset(50%)" }}>{status}</span>
        <button type="button" onClick={() => call.setMinimised(false)} aria-label={tr("call.restore", "Back to the call")} title={tr("call.restore", "Back to the call")} className="call-focus" data-testid="call-restore" style={SMALL_BUTTON}>
          <GrowIcon size={16} />
        </button>
        {paused ? <CallPauseButton call={call} size={32} icon={16} /> : mute(32, 16)}
        {end(32, 18)}
        <CallSharing call={call} style={{ flexBasis: "100%" }} />
      </div>,
      document.body,
    );
  }

  return createPortal(
    <div ref={ref} onPointerDown={onPointerDown} role="region" aria-label={label} data-testid="call-card" data-phase={state.phase}
      style={{ ...shell, width: WIDTH, borderRadius: 20, padding: 16, boxSizing: "border-box" }}>
      <CallMotion />
      <CallLastMinute call={call} />
      <div style={{ display: "flex", alignItems: "center", gap: 14 }}>
        <CallCrabButton call={call} name={name} size={64} />
        <div style={{ minWidth: 0, flex: 1 }}>
          <div style={{ fontSize: 15, fontWeight: 600, overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap", paddingRight: 28 }}>{name}</div>
          {state.phase !== "idle" && <CallTimer state={state} style={{ display: "block", fontSize: 22, fontWeight: 500, lineHeight: 1.3 }} />}
          <div role="status" data-testid="call-status" style={{ fontSize: 13, color: "rgba(255,255,255,0.8)", minHeight: 18 }}>{status}</div>
          {timeLeft && <div data-testid="call-time-left" style={{ fontSize: 12.5, color: "rgba(255,255,255,0.65)" }}>{timeLeft}</div>}
        </div>
        {live ? (
          <button type="button" onClick={() => call.setMinimised(true)} aria-label={tr("call.minimise", "Minimise")} title={tr("call.minimise", "Minimise")} className="call-focus" data-testid="call-minimise" style={{ ...SMALL_BUTTON, position: "absolute", top: 10, right: 10 }}>
            <ShrinkIcon size={16} />
          </button>
        ) : errorText ? (
          <button type="button" onClick={call.dismissFailure} aria-label={tr("call.close", "Close")} title={tr("call.close", "Close")} className="call-focus" data-testid="call-failure-close" style={{ ...SMALL_BUTTON, position: "absolute", top: 10, right: 10 }}>
            <CloseIcon size={16} />
          </button>
        ) : null}
      </div>
      {errorText && !live && (
        <p role="alert" data-testid="call-error" style={{ margin: "12px 0 0", fontSize: 13.5, lineHeight: 1.5 }}>{errorText}</p>
      )}
      {live && <CallAbout call={call} style={{ marginTop: 12, fontSize: 13.5 }} />}
      <CallHint call={call} style={{ marginTop: 12, fontSize: 12.5, color: "rgba(255,255,255,0.75)" }} />
      <CallSharing call={call} style={{ marginTop: 12 }} />
      {live && (
        <div style={{ display: "flex", justifyContent: "center", gap: 8, marginTop: 14 }}>
          <CallLouderButton louder={louder} size={46} icon={20} />
          {mute(46, 20)}
          <CallShareButton call={call} size={46} icon={20} />
          <CallPauseButton call={call} size={46} icon={20} />
          {end(46, 24)}
        </div>
      )}
    </div>,
    document.body,
  );
}
