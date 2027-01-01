import type { CallErrorCode } from "./engine";

/**
 * What a voice call is doing, as one pure function: no timers, no media, no
 * React. `src/hooks/useCall.ts` feeds it and acts on what comes out.
 *
 *   idle → connecting → listening ⇄ speaking
 *                       listening | speaking → working → listening | speaking
 *   listening | speaking | working → paused → connecting
 *   any live phase → ended | error → idle
 *
 * `muted` and `minimised` are flags beside the phase, not phases: a muted call
 * still speaks and a minimised one still listens.
 */

export type CallPhase = "idle" | "connecting" | "listening" | "speaking" | "working" | "paused" | "ended" | "error";

/** Why a call is over without anything having gone wrong. */
export type CallEndReason = "hangup" | "closed" | "pagehide" | "signed_out" | "time_limit" | "pause_limit";

export interface CallState {
  phase: CallPhase;
  muted: boolean;
  minimised: boolean;
  /** The press on Call: the timer counts from here, so it shows 00:00 at once. */
  startedAt: number | null;
  /** When it stopped, whichever way. The timer stands still from here. */
  endedAt: number | null;
  endReason: CallEndReason | null;
  error: { code: CallErrorCode; detail?: string } | null;
}

export const IDLE_CALL: CallState = Object.freeze({
  phase: "idle",
  muted: false,
  minimised: false,
  startedAt: null,
  endedAt: null,
  endReason: null,
  error: null,
});

/** How long a call may take to connect before it is given up. */
export const CALL_CONNECT_TIMEOUT_MS = 20_000;
/**
 * On Automatic a live call that fails for a passing reason is tried again,
 * every second and up to ten seconds after the press. A try still waiting at
 * fifteen is given up, so that the simple call has its turn within the limit above.
 */
export const CALL_LIVE_AGAIN_EVERY_MS = 1_000;
export const CALL_LIVE_AGAIN_MS = 10_000;
export const CALL_LIVE_GIVE_UP_MS = 15_000;
/** A try that began late, after a slow answer about the microphone, still gets this long. */
export const CALL_LIVE_LEAST_MS = 5_000;
/** The gateway ends a realtime voice session after 30 minutes; the page stops at the same mark. After a pause it is another session. */
export const CALL_MAX_MS = 30 * 60_000;
/** A pause nobody ends is the end of the call. */
export const CALL_PAUSE_MAX_MS = 30 * 60_000;
/** The longest a goodbye may hold up the end the owner asked for. The box waits for the page's word a little longer (`CALL_END_WAIT_MS`). */
export const CALL_GOODBYE_MS = 4_000;
/** How long an ended or failed call stays before a new one may start. */
export const CALL_SETTLE_MS = 1_500;

export type CallAction =
  | { type: "press"; at: number }
  | { type: "ready" }
  | { type: "engine"; state: "listening" | "speaking" | "working" }
  | { type: "pause" }
  /** The owner's press on Continue: the call connects again. */
  | { type: "resume" }
  | { type: "mute"; muted: boolean }
  | { type: "minimise"; minimised: boolean }
  | { type: "end"; at: number; reason: CallEndReason }
  | { type: "fail"; at: number; code: CallErrorCode; detail?: string }
  | { type: "settle" };

/** Is there a call to hang up: it holds the microphone, is about to, or is paused. */
export function isCallLive(phase: CallPhase): boolean {
  return phase === "connecting" || phase === "paused" || canPauseCall(phase);
}

/** Is there a conversation to pause: not before the line is up. */
export function canPauseCall(phase: CallPhase): boolean {
  return phase === "listening" || phase === "speaking" || phase === "working";
}

export function callReducer(state: CallState, action: CallAction): CallState {
  switch (action.type) {
    case "press":
      // Only the owner's press starts a call, and only when none is there.
      return state.phase === "idle" ? { ...IDLE_CALL, phase: "connecting", startedAt: action.at } : state;
    case "ready":
      return state.phase === "connecting" ? { ...state, phase: "listening" } : state;
    case "engine":
      // Not before `ready`: a level or a tool event that arrives while the
      // line is still opening must not announce a call nobody can talk in.
      // Nor one that is paused: its last word may still be on its way.
      if (!canPauseCall(state.phase) || state.phase === action.state) return state;
      return { ...state, phase: action.state };
    case "pause":
      return canPauseCall(state.phase) ? { ...state, phase: "paused" } : state;
    case "resume":
      return state.phase === "paused" ? { ...state, phase: "connecting" } : state;
    case "mute":
      return isCallLive(state.phase) && state.muted !== action.muted ? { ...state, muted: action.muted } : state;
    case "minimise":
      return isCallLive(state.phase) && state.minimised !== action.minimised
        ? { ...state, minimised: action.minimised }
        : state;
    case "end":
      return isCallLive(state.phase)
        ? { ...state, phase: "ended", endedAt: action.at, endReason: action.reason, minimised: false, muted: false }
        : state;
    case "fail":
      return isCallLive(state.phase)
        ? {
            ...state,
            phase: "error",
            endedAt: action.at,
            minimised: false,
            muted: false,
            error: { code: action.code, ...(action.detail ? { detail: action.detail } : {}) },
          }
        : state;
    case "settle":
      return state.phase === "ended" || state.phase === "error" ? IDLE_CALL : state;
  }
}

/** How long the call has lasted, for the timer and the card. */
export function callDurationMs(state: Pick<CallState, "startedAt" | "endedAt">, now: number): number {
  if (state.startedAt === null) return 0;
  return Math.max(0, (state.endedAt ?? now) - state.startedAt);
}

/** The live timer: `00:38`, and `1:02:07` past the hour. */
export function formatCallTimer(ms: number): string {
  const total = Math.max(0, Math.floor(ms / 1000));
  const two = (n: number) => String(n).padStart(2, "0");
  const hours = Math.floor(total / 3600);
  const rest = `${two(Math.floor((total % 3600) / 60))}:${two(total % 60)}`;
  return hours ? `${hours}:${rest}` : rest;
}

/* ── One call at a time ────────────────────────────────────────────────────
 * Several chats can be mounted in one page (the desktop's popup and every
 * window opened beside it), each with a hook of its own, so "is there a call"
 * cannot be component state. */

let lineHolder: symbol | null = null;
/** What goes on with the call that has the line, while that call is paused. */
let goOn: (() => void) | null = null;
/** The last call of this page has ended, and the page has not listened for the wake phrase since. */
let callWasHere = false;
const lineWatchers = new Set<() => void>();
const holdLine = (holder: symbol | null) => { lineHolder = holder; for (const watcher of [...lineWatchers]) watcher(); };

/** A call has the line, whichever chat placed it: no composer opens the microphone meanwhile. */
export const isCallLineTaken = () => lineHolder !== null;
/** That call is paused: it hears nothing, and this page may listen for the wake phrase. */
export const isCallPaused = () => goOn !== null;
/** The wake phrase was said: a paused call goes on, instead of a new one. False when none is paused. */
export function resumePausedCall(): boolean {
  const next = goOn;
  next?.();
  return next !== null;
}
/** Whether a call of this page's has ended since this was last asked. */
export function takeCallWasHere(): boolean {
  const was = callWasHere;
  callWasHere = false;
  return was;
}
export function watchCallLine(watcher: () => void): () => void {
  lineWatchers.add(watcher);
  return () => { lineWatchers.delete(watcher); };
}

/**
 * Whoever holds this lock may listen for the wake phrase: one tab of a browser,
 * however many are open, and only once nobody holds `CALL_LOCK` (`wake-listen.ts`).
 */
export const WAKE_LOCK = "clawbox-wake-word";
/** Every call of the browser holds this one, side by side, so listening waits for the last of them to end. */
export const CALL_LOCK = "clawbox-call";
/** Whoever listens now is stopped. */
function takeWakeLock(): void {
  void globalThis.navigator?.locks?.request(WAKE_LOCK, { steal: true }, () => {}).catch(() => {});
}
function silenceWakeWord(): () => void {
  let release = () => {};
  const over = new Promise<void>((done) => { release = done; });
  const locks = globalThis.navigator?.locks;
  void locks?.request(CALL_LOCK, { mode: "shared" }, () => over).catch(() => {});
  // In this order: whoever listened finds the call in its way.
  takeWakeLock();
  return release;
}

/**
 * Take the page's one line, or null when another chat's call has it. `pause`
 * keeps it, and what goes on with the call; null once it has. `CALL_LOCK` is
 * held on: another tab would answer the wake phrase with a call of its own.
 */
export function claimCallLine(): { release: () => void; pause: (next: (() => void) | null) => void } | null {
  if (lineHolder) return null;
  const me = Symbol("call");
  const listenAgain = silenceWakeWord();
  holdLine(me);
  return {
    release: () => { if (lineHolder === me) { goOn = null; callWasHere = true; holdLine(null); listenAgain(); } },
    pause: (next) => {
      if (lineHolder !== me) return;
      goOn = next;
      if (!next) takeWakeLock();
      holdLine(me);
    },
  };
}
