"use client";

import { useEffect, useRef, useState } from "react";
import CrabWaitMark from "@/components/CrabWaitMark";
import { displayCaptureSupported } from "@/components/screenshot/display-capture";
import type { CallControls } from "@/hooks/useCall";
import type { useLouder } from "@/hooks/useLouder";
import { CALL_PAUSE_MAX_MS, callDurationMs, canPauseCall, formatCallTimer, isCallLive, type CallState } from "@/lib/call/call-state";
import type { CallErrorCode } from "@/lib/call/engine";
import { useWakePage } from "@/lib/call/wake-listen";
import { userChatLimitSentence } from "@/lib/chat-error-text";
import { CLAWBOX_CRAB_DATA_URI } from "@/lib/clawbox-crab-inline";
import { useT } from "@/lib/i18n";
import { useTr } from "@/lib/i18n-floor";

/** What both faces of a call — the phone's full screen and the desktop's card — are drawn from. */

export interface CallViewProps {
  call: CallControls;
  /** The assistant's own name. */
  name: string;
}

export const END_RED = "#dc2626";

/** The codes the engines speak, as the catalogue's camelCase keys, with the English beside them. */
export const CALL_ERROR_TEXTS: Record<Exclude<CallErrorCode, "chat_limit">, readonly [key: string, english: string]> = {
  insecure: ["call.error.insecure", "Calls need a secure page. Open ClawBox through Remote Access (https) to call."],
  mic_denied: ["call.error.micDenied", "ClawBox can't use your microphone. Allow it in the browser and try again."],
  mic_lost: ["call.error.micLost", "The microphone was disconnected, so the call ended."],
  no_engine: ["call.error.noEngine", "Calls need ChatGPT sign-in, ClawBox AI, or voice input and spoken replies. Set one up in Settings → Voice."],
  chatgpt_required: ["call.error.chatgptRequired", "Live calls with gpt-live-1.1-codex need ChatGPT sign-in. Sign in under Settings → AI, or pick another call engine."],
  auth_failed: ["call.error.authFailed", "ChatGPT refused the call. Check the signed-in account in Settings → AI."],
  limit: ["call.error.limit", "Your live call minutes for this week are used up. They come back on {date}."],
  limit_reached: ["call.error.limitReached", "Your ClawBox AI allowance for live calls is used up."],
  call_active: ["call.error.callActive", "A live call is already open on your ClawBox AI account, or the last one is still ending. Try again in a moment."],
  clawai_sign_in: ["call.error.clawaiSignIn", "Sign in to ClawBox AI once more in Settings → AI, then call again."],
  email_unconfirmed: ["call.error.emailUnconfirmed", "Confirm the email address of your ClawBox AI account, then call again."],
  try_later: ["call.error.tryLater", "Live calls through ClawBox AI can't start right now. Try again later."],
  busy: ["call.error.busy", "Too many calls are open on this ClawBox. End another call and try again."],
  network: ["call.error.network", "The call connection was lost."],
};

/** A failure in the owner's words. Only `limit` names a date; whoever knows it hands it over as the detail. */
export function useCallErrorText(): (code: CallErrorCode, detail?: string | null) => string {
  const tr = useTr();
  const { locale } = useT();
  return (code, detail) => {
    // The very sentence a typed message past the limit is refused with.
    if (code === "chat_limit") return userChatLimitSentence(detail) ?? "";
    const [key, english] = CALL_ERROR_TEXTS[code];
    if (code !== "limit") return tr(key, english);
    const at = new Date(detail ?? "");
    return tr(key, english, { date: Number.isNaN(at.getTime()) ? detail ?? "" : at.toLocaleDateString(locale, { day: "numeric", month: "long" }) });
  };
}

/** The last failure in the owner's words, or null. */
export function useCallFailureText({ failure }: Pick<CallControls, "failure">): string | null {
  const errorText = useCallErrorText();
  return failure && errorText(failure.code, failure.detail);
}

/** Live minutes in words, whole ones: never more than is left. */
export function useMinutesLeft(): (seconds: number) => string {
  const tr = useTr();
  return (seconds) => seconds < 60
    ? tr("call.lastMinute", "Less than a minute left")
    : tr("call.minutesLeft", "{minutes} min left", { minutes: Math.floor(seconds / 60) });
}

/** What the call on screen still has. Null on a call without a limit of its own. */
export function useCallTimeLeft({ state, secondsLeft }: Pick<CallControls, "state" | "secondsLeft">): string | null {
  const minutesLeft = useMinutesLeft();
  return secondsLeft === null || !isCallLive(state.phase) ? null : minutesLeft(secondsLeft);
}

/** Said to who cannot see it, once: that the last minute has begun. */
export function CallLastMinute({ call }: { call: Pick<CallControls, "state" | "secondsLeft"> }) {
  const timeLeft = useCallTimeLeft(call);
  return (
    <span aria-live="polite" data-testid="call-last-minute" style={{ position: "absolute", width: 1, height: 1, overflow: "hidden", clipPath: "inset(50%)" }}>
      {call.secondsLeft !== null && call.secondsLeft < 60 ? timeLeft : null}
    </span>
  );
}

/** What the call is doing, in a word or two. */
export function useCallStatus({ state, sayHello, pausesSoon }: Pick<CallControls, "state" | "sayHello" | "pausesSoon">): string {
  const tr = useTr();
  if (state.phase === "ended") return tr("call.status.ended", "Call ended");
  if (state.phase === "error" || state.phase === "idle") return "";
  if (state.phase === "connecting") return tr("call.status.connecting", "Connecting…");
  if (state.phase === "paused") return tr("call.status.paused", "Paused");
  if (pausesSoon) return tr("call.status.pausesSoon", "Pausing soon");
  if (state.muted) return tr("call.status.muted", "Muted");
  if (state.phase === "working") return tr("call.status.working", "Working on it…");
  if (state.phase === "speaking") return tr("call.status.speaking", "Speaking");
  return sayHello ? tr("call.sayHello", "Say hello") : tr("call.status.listening", "Listening");
}

/** Counts by itself, so a second passing never renders the chat around it. */
export function CallTimer({ state, style }: { state: CallState; style?: React.CSSProperties }) {
  const [now, setNow] = useState(() => Date.now());
  const running = isCallLive(state.phase);
  useEffect(() => {
    if (!running) return;
    const timer = setInterval(() => setNow(Date.now()), 250);
    return () => clearInterval(timer);
  }, [running]);
  return (
    <span data-testid="call-timer" style={{ fontVariantNumeric: "tabular-nums", ...style }}>
      {formatCallTimer(callDurationMs(state, now))}
    </span>
  );
}

/** The left claw's outline in the crab's picture, in percent: past the eye, along the head, round the joint. */
const CLAW_EDGE = [[39, 0], [39, 29.5], [33, 31], [30, 34], [30, 39.5], [25, 40.5], [23.5, 42], [20, 48], [18, 50.5], [11, 52], [4, 49], [0, 47]] as const;
/** The picture is as good as symmetric: the right claw is the left one seen in a mirror. */
const MIRRORED = CLAW_EDGE.map(([x, y]) => [100 - x, y] as const);
const polygon = (points: readonly (readonly [number, number])[]) => `polygon(${points.map(([x, y]) => `${x}% ${y}%`).join(", ")})`;
const CLAW_LEFT = polygon([[0, 0], ...CLAW_EDGE]);
const CLAW_RIGHT = polygon([[100, 0], ...MIRRORED]);
const CLAWLESS = polygon([...CLAW_EDGE, [0, 100], [100, 100], ...[...MIRRORED].reverse()]);

/**
 * The crab, doing what the call does: breathing while it listens, waving its
 * claws with its own voice while it speaks, in its rings while it works, eyes
 * closed while the owner is muted or the call is paused.
 *
 * The claws follow the sound through a CSS variable written straight onto the
 * element: twenty times a second is no rate to render React at.
 */
export function CallCrab({ call, size }: { call: Pick<CallControls, "state" | "outputLevel">; size: number }) {
  const { state, outputLevel } = call;
  const ref = useRef<HTMLDivElement>(null);
  const pose = state.muted && isCallLive(state.phase) && state.phase !== "paused" ? "muted" : state.phase;
  useEffect(() => {
    const el = ref.current;
    if (pose !== "speaking" || !el) return;
    let shown = 0;
    const timer = setInterval(() => {
      // Speech sits around 0.05-0.2; the claws follow it up fast and down slow.
      const target = Math.min(1, outputLevel() * 6);
      shown = target > shown ? target : shown + (target - shown) * 0.35;
      el.style.setProperty("--call-level", shown.toFixed(3));
    }, 50);
    return () => {
      clearInterval(timer);
      el.style.removeProperty("--call-level");
    };
  }, [pose, outputLevel]);

  if (pose === "working") {
    // The mark's own crab is under half its width, so the mark is drawn larger
    // than the crab's box: the dots run round its edge, the faint rings outside.
    const mark = Math.round(size * 1.55);
    return (
      <div data-testid="call-crab" data-pose="working" style={{ width: size, height: size, display: "flex", alignItems: "center", justifyContent: "center", flexShrink: 0 }}>
        <div style={{ width: mark, height: mark, flexShrink: 0 }}><CrabWaitMark size={mark} /></div>
      </div>
    );
  }
  const src = pose === "muted" || pose === "paused" ? "/clawbox-crab-sleep.png" : CLAWBOX_CRAB_DATA_URI;
  const layer = (clip: string | undefined, extra?: React.CSSProperties) => (
    // eslint-disable-next-line @next/next/no-img-element
    <img
      src={src}
      alt=""
      draggable={false}
      style={{ position: "absolute", inset: 0, width: "100%", height: "100%", objectFit: "contain", clipPath: clip, ...extra }}
    />
  );
  return (
    <div
      ref={ref}
      data-testid="call-crab"
      data-pose={pose}
      className={pose === "listening" ? "call-crab-breathe" : pose === "connecting" ? "call-crab-wait" : undefined}
      style={{ position: "relative", width: size, height: size, flexShrink: 0 }}
    >
      {pose === "speaking" ? (
        <div style={{ position: "absolute", inset: 0, transform: "scale(calc(1 + var(--call-level, 0) * 0.05))" }}>
          {layer(CLAWLESS)}
          {layer(CLAW_LEFT, { transformOrigin: "11% 51%", transform: "rotate(calc(var(--call-level, 0) * -12deg))", transition: "transform 60ms linear" })}
          {layer(CLAW_RIGHT, { transformOrigin: "89% 51%", transform: "rotate(calc(var(--call-level, 0) * 12deg))", transition: "transform 60ms linear" })}
        </div>
      ) : layer(undefined)}
    </div>
  );
}

/** The keyframes both views use, once per view on screen. */
export function CallMotion() {
  return (
    <style>{`
      @keyframes call-breathe { 0%, 100% { transform: scale(1) } 50% { transform: scale(1.05) } }
      @keyframes call-wait { 0%, 100% { opacity: 1 } 50% { opacity: 0.55 } }
      @keyframes call-drift-a { from { transform: translate(-12%, -8%) scale(1) } to { transform: translate(14%, 12%) scale(1.25) } }
      @keyframes call-drift-b { from { transform: translate(10%, 10%) scale(1.2) } to { transform: translate(-14%, -10%) scale(1) } }
      .call-crab-breathe { animation: call-breathe 3.6s ease-in-out infinite }
      .call-crab-wait { animation: call-wait 1.6s ease-in-out infinite }
      .call-row > * { flex: 0 0 clamp(80px, 25%, 116px) }
      .call-focus:focus-visible { outline: 2px solid #fff; outline-offset: 3px }
      @media (prefers-reduced-motion: reduce) {
        .call-crab-breathe, .call-crab-wait, .call-drift { animation: none !important }
      }
    `}</style>
  );
}

/** The crab as a button where a tap on it means something, and plain where it does not. */
export function CallCrabButton({ call, name, size }: CallViewProps & { size: number }) {
  const tr = useTr();
  const crab = <CallCrab call={call} size={size} />;
  if (call.fullDuplex || !canPauseCall(call.state.phase)) return crab;
  return (
    <button
      type="button"
      onClick={call.interrupt}
      aria-label={tr("call.interrupt", "Interrupt {name}", { name })}
      title={tr("call.interrupt", "Interrupt {name}", { name })}
      data-testid="call-interrupt"
      className="call-focus"
      style={{ background: "none", border: "none", padding: 0, cursor: "pointer", borderRadius: "50%", lineHeight: 0 }}
    >
      {crab}
    </button>
  );
}

type IconProps = { size: number };

export const HangUpIcon = ({ size }: IconProps) => (
  <svg width={size} height={size} viewBox="0 0 24 24" fill="currentColor" aria-hidden="true">
    <path d="M12 9c-1.6 0-3.15.25-4.6.72v3.1c0 .39-.23.74-.56.9-.98.49-1.87 1.12-2.66 1.85-.18.18-.43.28-.7.28-.28 0-.53-.11-.71-.29L.29 13.08a.99.99 0 0 1 0-1.41C3.34 8.78 7.46 7 12 7s8.66 1.78 11.71 4.67c.18.18.29.43.29.71 0 .28-.11.53-.29.71l-2.48 2.48c-.18.18-.43.29-.71.29-.27 0-.52-.11-.7-.28a11.27 11.27 0 0 0-2.67-1.85.996.996 0 0 1-.56-.9v-3.1C15.15 9.25 13.6 9 12 9z" />
  </svg>
);

export const PhoneIcon = ({ size }: IconProps) => (
  <svg width={size} height={size} viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
    <path d="M22 16.92v3a2 2 0 0 1-2.18 2 19.8 19.8 0 0 1-8.63-3.07 19.5 19.5 0 0 1-6-6A19.8 19.8 0 0 1 2.12 4.18 2 2 0 0 1 4.11 2h3a2 2 0 0 1 2 1.72c.13.96.36 1.9.7 2.81a2 2 0 0 1-.45 2.11L8.09 9.91a16 16 0 0 0 6 6l1.27-1.27a2 2 0 0 1 2.11-.45c.91.34 1.85.57 2.81.7A2 2 0 0 1 22 16.92z" />
  </svg>
);

export const MicIcon = ({ size, off }: IconProps & { off: boolean }) => (
  <svg width={size} height={size} viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true" data-testid={off ? "call-mic-off" : "call-mic-on"}>
    <rect x="9" y="2" width="6" height="12" rx="3" fill={off ? "none" : "currentColor"} />
    <path d="M5 11a7 7 0 0 0 14 0M12 18v4" />
    {off && <path d="M3 3l18 18" />}
  </svg>
);

export const PauseIcon = ({ size }: IconProps) => (
  <svg width={size} height={size} viewBox="0 0 24 24" fill="currentColor" aria-hidden="true">
    <rect x="5.5" y="4" width="4.5" height="16" rx="1.5" />
    <rect x="14" y="4" width="4.5" height="16" rx="1.5" />
  </svg>
);

export const ContinueIcon = ({ size }: IconProps) => (
  <svg width={size} height={size} viewBox="0 0 24 24" fill="currentColor" aria-hidden="true">
    <path d="M8 4.8v14.4a1 1 0 0 0 1.53.85l11.3-7.2a1 1 0 0 0 0-1.7L9.53 3.95A1 1 0 0 0 8 4.8z" />
  </svg>
);

export const ShareScreenIcon = ({ size, on }: IconProps & { on: boolean }) => (
  <svg width={size} height={size} viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
    <rect x="2.5" y="4" width="19" height="13" rx="2" />
    <path d={on ? "M9.5 8l5 5M14.5 8l-5 5M8 21h8" : "M12 14V8M9.2 10.4 12 7.6l2.8 2.8M8 21h8"} />
  </svg>
);

export const SpeakerIcon = ({ size }: IconProps) => (
  <svg width={size} height={size} viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
    <path d="M11 5 6 9H3v6h3l5 4z" fill="currentColor" />
    <path d="M15.5 8.5a5 5 0 0 1 0 7M18.5 5.5a9 9 0 0 1 0 13" />
  </svg>
);

export const ShrinkIcon = ({ size }: IconProps) => (
  <svg width={size} height={size} viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
    <path d="M20 4l-6 6M14 5v5h5M4 20l6-6M10 19v-5H5" />
  </svg>
);

export const GrowIcon = ({ size }: IconProps) => (
  <svg width={size} height={size} viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
    <path d="M14 10l6-6M15 4h5v5M10 14l-6 6M9 20H4v-5" />
  </svg>
);

export const CloseIcon = ({ size }: IconProps) => (
  <svg width={size} height={size} viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2.2" strokeLinecap="round" aria-hidden="true">
    <path d="M6 6l12 12M18 6L6 18" />
  </svg>
);

export const LaterIcon = ({ size }: IconProps) => (
  <svg width={size} height={size} viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
    <circle cx="12" cy="12" r="9" />
    <path d="M12 7v5l3.5 2" />
  </svg>
);

/** What the assistant rang about, for as long as that call is up. */
export function CallAbout({ call, style }: { call: Pick<CallControls, "about">; style?: React.CSSProperties }) {
  return call.about ? <p data-testid="call-about" style={{ margin: 0, lineHeight: 1.45, overflowWrap: "anywhere", ...style }}>{call.about}</p> : null;
}

/** One round button of a call: the red End, Mute, Louder. */
export function CallRoundButton({ label, size, tone, pressed, off = false, showLabel, onClick, testId, children }: {
  label: string;
  size: number;
  /** `end` red, `answer` green, `glass` quiet, `on` lit white, `off` white with a red sign: a microphone that is shut. */
  tone: "end" | "answer" | "glass" | "on" | "off";
  pressed?: boolean;
  /** It does nothing now, and keeps its place and the focus. */
  off?: boolean;
  /** The word under it, as on a phone. */
  showLabel?: boolean;
  onClick: () => void;
  testId: string;
  children: React.ReactNode;
}) {
  const look = tone === "end"
    ? { background: END_RED, color: "#fff" }
    : tone === "answer"
      ? { background: "#15803d", color: "#fff" }
    : tone === "on"
      ? { background: "#fff", color: "#111827" }
      : tone === "off"
        ? { background: "#fff", color: END_RED }
        : { background: "rgba(255,255,255,0.16)", color: "#fff" };
  const button = (
    <button
      type="button"
      onClick={onClick}
      aria-label={label}
      aria-pressed={pressed}
      aria-disabled={off || undefined}
      title={showLabel ? undefined : label}
      data-testid={testId}
      className="call-focus"
      style={{
        width: size, height: size, borderRadius: "50%", border: "none", padding: 0, cursor: off ? "default" : "pointer", flexShrink: 0,
        display: "flex", alignItems: "center", justifyContent: "center", ...look, ...(off ? { opacity: 0.4 } : {}),
      }}
    >
      {children}
    </button>
  );
  if (!showLabel) return button;
  return (
    <div style={{ display: "flex", flexDirection: "column", alignItems: "center", gap: 10, minWidth: 0 }}>
      {button}
      {/* One line high whatever it says: a second line stands in the room under it, and no button moves. */}
      <span aria-hidden="true" style={{ height: 18, lineHeight: "18px", fontSize: "min(14px, 3.9vw)", maxWidth: "100%", overflowWrap: "break-word", textAlign: "center", color: "#fff" }}>{label}</span>
    </div>
  );
}

/** Pause, and in its place Continue: the thumb that pressed the one finds the other. */
export function CallPauseButton({ call, size, icon, showLabel }: { call: CallControls; size: number; icon: number; showLabel?: boolean }) {
  const tr = useTr();
  const paused = call.state.phase === "paused";
  return (
    <CallRoundButton
      label={paused ? tr("call.resume", "Continue") : tr("call.pause", "Pause")}
      size={size}
      tone={paused ? "answer" : "glass"}
      off={!paused && !canPauseCall(call.state.phase)}
      showLabel={showLabel}
      onClick={paused ? call.resume : call.pause}
      testId={paused ? "call-resume" : "call-pause"}
    >
      {paused ? <ContinueIcon size={icon} /> : <PauseIcon size={icon} />}
    </CallRoundButton>
  );
}

/** Lit while the voice is louder than the browser plays it. Not there where the browser has no way to do that. */
export function CallLouderButton({ louder, size, icon, showLabel }: { louder: ReturnType<typeof useLouder>; size: number; icon: number; showLabel?: boolean }) {
  const tr = useTr();
  if (!louder.available) return null;
  return (
    <CallRoundButton label={tr("call.louder", "Louder")} size={size} tone={louder.on ? "on" : "glass"} pressed={louder.on} showLabel={showLabel} onClick={louder.toggle} testId="call-speaker">
      <SpeakerIcon size={icon} />
    </CallRoundButton>
  );
}

/** Beside Mute. Not there where the browser can share no screen: on a page that is not secure, and on most phones. */
export function CallShareButton({ call, size, icon, showLabel }: { call: CallControls; size: number; icon: number; showLabel?: boolean }) {
  const tr = useTr();
  if (!displayCaptureSupported()) return null;
  return (
    <CallRoundButton
      label={call.sharing ? tr("call.stopSharing", "Stop sharing") : tr("call.shareScreen", "Share screen")}
      size={size}
      tone={call.sharing ? "on" : "glass"}
      off={!call.sharing && !canPauseCall(call.state.phase)}
      showLabel={showLabel}
      onClick={call.sharing ? call.stopSharing : call.shareScreen}
      testId="call-share"
    >
      <ShareScreenIcon size={icon} on={call.sharing} />
    </CallRoundButton>
  );
}

/** For as long as a screen is shared, on every face of the call. */
export function CallSharing({ call, style }: { call: Pick<CallControls, "sharing" | "state" | "stopSharing">; style?: React.CSSProperties }) {
  const tr = useTr();
  if (!call.sharing) return null;
  return (
    <div data-testid="call-sharing" style={{ display: "flex", alignItems: "center", gap: 10, boxSizing: "border-box", padding: "6px 6px 6px 12px", borderRadius: 12, background: "#fff", color: "#111827", fontSize: 13.5, lineHeight: 1.35, ...style }}>
      <span aria-hidden="true" style={{ width: 9, height: 9, borderRadius: "50%", background: END_RED, flexShrink: 0 }} />
      <span role="status" style={{ flex: 1, minWidth: 0, fontWeight: 600, textAlign: "left" }}>
        {call.state.phase === "paused" ? tr("call.sharingPaused", "Your screen is not seen during the pause") : tr("call.sharing", "You are sharing your screen")}
      </span>
      <button type="button" onClick={call.stopSharing} aria-label={tr("call.stopSharing", "Stop sharing")} data-testid="call-sharing-stop"
        style={{ minHeight: 32, padding: "0 14px", borderRadius: 9, border: "none", background: END_RED, color: "#fff", fontSize: 13.5, fontWeight: 600, cursor: "pointer", flexShrink: 0 }}>
        {tr("call.sharingStop", "Stop")}
      </button>
    </div>
  );
}

/** What to know about the call as it is: that a pause is silent and does not last for ever, how one that comes by itself is stopped, or how a simple call is interrupted. */
export function CallHint({ call, style }: { call: Pick<CallControls, "state" | "fullDuplex" | "pausesSoon">; style?: React.CSSProperties }) {
  const tr = useTr();
  const { phase } = call.state;
  const { listening, phrase } = useWakePage();
  if (phase === "paused") {
    const minutes = { minutes: CALL_PAUSE_MAX_MS / 60_000 };
    const ends = tr("call.pausedEnds", "After a pause of {minutes} minutes the call ends.", minutes);
    // The wake phrase has a microphone of its own, which may be on already before it brings any sound.
    const said = listening === "starting" || listening === "press" || listening === "silent" ? ends
      : listening === "listening" ? `${tr("call.wake.listening", "Listening for “{phrase}”", { phrase })} · ${ends}`
      : tr("call.pausedHint", "Your microphone is off. After a pause of {minutes} minutes the call ends.", minutes);
    return <p data-testid="call-paused-hint" style={{ margin: 0, lineHeight: 1.45, ...style }}>{said}</p>;
  }
  if (call.pausesSoon) {
    return (
      <p data-testid="call-silence-hint" style={{ margin: 0, lineHeight: 1.45, ...style }}>
        {call.state.muted ? tr("call.silenceHintMuted", "Press here and the call goes on.") : tr("call.silenceHint", "Say something or press here, and the call goes on.")}
      </p>
    );
  }
  if (call.fullDuplex || !canPauseCall(phase)) return null;
  return <p data-testid="call-slow-mode" style={{ margin: 0, lineHeight: 1.45, ...style }}>{tr("call.slowMode", "Simple call: a little slower. Tap the crab to interrupt.")}</p>;
}
