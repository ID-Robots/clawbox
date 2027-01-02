"use client";

import { useCallback, useEffect, useLayoutEffect, useMemo, useReducer, useRef, useState } from "react";
import { shareDisplay, type DisplayShare } from "@/components/screenshot/display-capture";
import {
  CALL_CONNECT_TIMEOUT_MS,
  CALL_GOODBYE_MS,
  CALL_LIVE_AGAIN_EVERY_MS,
  CALL_LIVE_AGAIN_MS,
  CALL_LIVE_GIVE_UP_MS,
  CALL_LIVE_LEAST_MS,
  CALL_MAX_MS,
  CALL_PAUSE_MAX_MS,
  CALL_SETTLE_MS,
  callReducer,
  claimCallLine,
  IDLE_CALL,
  isCallLive,
  type CallEndReason,
  type CallState,
} from "@/lib/call/call-state";
import {
  CallError,
  type CallEngine,
  type CallEngineId,
  type CallErrorCode,
  type CallEvent,
  type CallGateway,
  type CallTurn,
  type CallTurnAnswer,
  type CallVoice,
  REQUEST_FAILED,
} from "@/lib/call/engine";
import { createClawboxAiLiveEngine } from "@/lib/call/engine-clawbox-ai-live";
import { createOpenclawLiveEngine, liveMayRecover } from "@/lib/call/engine-openclaw-live";
import { createSimpleCallEngine } from "@/lib/call/engine-simple";
import { asksToEndCall, asksToPauseCall, asksToStopSharing, saysOnlyGoodbye, speaksOfEndingCall, withoutPauseWord } from "@/lib/call/end-request";
import { createLiveWords, type LiveWords } from "@/lib/call/live-words";
import type { ScreenWord } from "@/lib/call/open-calls";
import { createSilenceWatch, hasWords, type SilenceWatch } from "@/lib/call/silence";
import { createCallTones, type CallTones } from "@/lib/call/tones";
import type { EndedCall } from "@/lib/call/ended-call";
import type { CallLiveMissing } from "@/lib/call/pick";
import { userChatLimitSentence } from "@/lib/chat-error-text";
import { uuid } from "@/lib/chat-history-cache";
import { readCaptureAvailability } from "@/lib/chat-voice-input";
import { HarnessError } from "@/lib/harness/transport";

/**
 * The shell of a voice call: it owns the microphone, the sound, the clock and
 * the order things close in, and is the same for every engine.
 *
 * THE MICROPHONE IS RELEASED FIRST, ON EVERY WAY OUT. There is one way out —
 * `finish` below — and hanging up, a failure, a refused offer, the page going
 * away, the owner signing out, a lost gateway, the time limit and the chat
 * closing all take it. It never waits for the network.
 *
 * A PAUSE IS NOT A WAY OUT, but it lets go of the same things in the same order
 * (`closeLine`): no microphone is open and no provider's session, which would
 * count its time and close by itself. To go on is to dial once more, in the
 * same conversation.
 *
 * A SHARED SCREEN ends with the call, in the same `finish`. It stays shared
 * through a pause, because only its person can choose it again in the browser,
 * but no picture of it is taken then.
 */

export interface EngineNow {
  engine?: CallEngineId;
  voice: CallVoice;
  clears?: number;
  automatic?: { simple: boolean };
  missing?: CallLiveMissing;
  left?: number;
  silenceMinutes?: number;
  callerName?: string;
}

/** What the chat lends a call. Every function reads the chat's live state when it is called. */
export interface CallHost {
  /** The conversation on screen: the one a new call belongs to. */
  sessionKey(): string;
  /** The chat's own gateway socket; null on a harness that has none. The connection that opens a live call owns it. */
  socket(): WebSocket | null;
  request(method: string, params: Record<string, unknown>): Promise<unknown>;
  sendTurn(turn: CallTurn): Promise<CallTurnAnswer>;
  /**
   * The engine and voice the box would use now, asked at the press: the owner may have
   * chosen another one on a page this one has not heard from. `refused` when
   * their choice cannot be used: it is never swapped for another engine. Null
   * when the box does not say, no `engine` while it has not picked one: the
   * engine on the button is tried. `automatic` when the owner chose no engine by
   * name: a live call that does not connect may then become a simple one, where
   * there is one. `missing`: why Automatic had no live call to offer. `left`: the
   * live seconds the plan has. `silenceMinutes`: as in `UseCallOptions`.
   * `callerName`: what the owner is called, if the box was told.
   */
  engineNow?(sessionKey: string, going: { engine: CallEngineId; signal: AbortSignal }): Promise<EngineNow | { refused: CallErrorCode; detail?: string } | null>;
  /** Automatic goes out on the simple engine instead of the live one. */
  simpleInstead?(why: CallLiveMissing, detail?: string): void;
  /**
   * On OpenClaw: which conversation `sessionKey` stands for now. Another answer
   * after a reset, which keeps the session's id, so its `lifecycleRevision` is
   * in it. Undefined where `clears` says it, null when nobody could tell.
   */
  conversationNow?(sessionKey: string): Promise<string | null | undefined>;
  /**
   * Lets the box know that this call is up, until the returned function says
   * that it is over. `onEndAsked`: the assistant was asked to end it; false
   * when the call goes on. `onPauseAsked`: to pause it; false when it is not
   * paused by that. `onScreenAsked`: to look at the screen that is shared in
   * it, or to stop that.
   */
  holdLine?(call: { callId: string; sessionKey: string }, onEndAsked: () => boolean, onPauseAsked: () => boolean, onScreenAsked: (what: "look" | "stop") => ScreenWord): () => void;
  /** Whether it is the owner's main conversation, where the box itself puts what the assistant rang about. */
  isMain?(sessionKey: string): boolean;
  /** The call begins, or its caller begins to speak in it: from now on what is asked for in `sessionKey` is asked for on this page's desktop. */
  spokenHere?(sessionKey: string): void;
  /** A turn the call sent has settled in `sessionKey`. */
  onTurnSettled?(sessionKey: string): void;
  /** The call has paused by itself: nothing was said for `minutes`. */
  onSilence?(sessionKey: string, minutes: number): void;
  onEnded(call: EndedCall): void;
  /** The other side has heard that the call is over. */
  onClosed?(engine: CallEngineId): void;
}

export interface UseCallOptions {
  /** The session of the person whose chat this is: false ends a call that is up. */
  allowed: boolean;
  engine: CallEngineId | null;
  /** Why there is no `engine`. The Call button is not there then, but the wake phrase still is. */
  reason?: CallErrorCode | null;
  /** What `reason` names beside itself: the day the live minutes come back. */
  reasonDetail?: string | null;
  voice: CallVoice;
  /** The assistant's first line, other words each time: in a new call, or in one that goes on after a pause. */
  greeting?: (resumed: boolean, name?: string) => string;
  /** What an engine that speaks given words says when the owner asked for the end. */
  goodbye?: string;
  /** And when they asked for a pause. */
  pausedWord?: string;
  /** What is said once the call goes on when a request failed during a pause, in the owner's language. */
  requestFailed?: string;
  /** After how long without a word of the owner's the call pauses by itself. None: never. */
  silenceMinutes?: number;
  host: CallHost;
  /** Test seam. */
  createEngine?: (id: CallEngineId, parts: EngineParts) => CallEngine;
}

export interface EngineParts {
  gateway: CallGateway | null;
  voice: CallVoice;
  host: CallHost;
  /** Names a turn: with it the box knows which call it was spoken in (`askedTurns` in `call/asker.ts`). */
  newId: () => string;
}

export interface CallControls {
  state: CallState;
  engine: CallEngineId | null;
  fullDuplex: boolean;
  /** The assistant waits for the owner's first words: the screen says so. */
  sayHello: boolean;
  /** The owner has said nothing for so long that the call is about to pause: a word or any press keeps it going. */
  pausesSoon: boolean;
  /** How long a call through ClawBox AI may still go on, as last counted there; null on the others. */
  secondsLeft: number | null;
  /** The last failure, until the owner closes it or calls again: 1.5 s is no time to read a sentence. */
  failure: { code: CallErrorCode; detail?: string } | null;
  /** What the assistant rang about, while the call it was answered with is up. */
  about: string | null;
  /** The person shares their screen in this call. */
  sharing: boolean;
  /** What the assistant says, as it says it. */
  words: LiveWords;
  dismissFailure(): void;
  /** `about`: the owner has answered a call of the assistant's, which was about this. */
  start(about?: string): void;
  hangUp(): void;
  /** That conversation is being deleted: a call placed in it ends, any other goes on. */
  hangUpIn(sessionKey: string): void;
  toggleMute(): void;
  /** Nothing is heard and nothing said until `resume`; after CALL_PAUSE_MAX_MS the call is over. */
  pause(): void;
  resume(): void;
  /** Has the browser ask for a screen, window or tab. From the person's own press and from nothing else. */
  shareScreen(): void;
  stopSharing(): void;
  setMinimised(minimised: boolean): void;
  interrupt(): void;
  outputLevel(): number;
  /** The sound's own element, for the Louder button. */
  output(): HTMLAudioElement | null;
}

/** How often the chat is asked for its new socket once the one in use has closed. */
const NEXT_SOCKET_MS = 50;

/**
 * A call's events and requests over the chat's socket, seen before the chat
 * filters them by conversation. Whoever still listens when it closes, as a
 * paused call does with the phone in a pocket, goes over to the chat's `next`.
 */
export function gatewayFromSocket(socket: WebSocket, request: CallHost["request"], next: CallHost["socket"] = () => null): CallGateway {
  return {
    request,
    onEvent(listener) {
      const onMessage = (message: MessageEvent) => {
        let frame: { type?: unknown; event?: unknown; payload?: unknown };
        try { frame = JSON.parse(String(message.data)); } catch { return; }
        if (frame?.type !== "event" || typeof frame.event !== "string") return;
        if (!frame.payload || typeof frame.payload !== "object") return;
        listener(frame.event, frame.payload as Record<string, unknown>);
      };
      const over = new AbortController();
      let looking: ReturnType<typeof setInterval> | undefined;
      const hear = (line: WebSocket) => {
        clearInterval(looking);
        const look = () => { const now = next(); if (now && now !== line) hear(now); };
        const lost = () => { looking = setInterval(look, NEXT_SOCKET_MS); };
        // Closed before anybody listened, as for a question that waited behind another: it says so no more.
        if (line.readyState === WebSocket.CLOSED) { lost(); look(); return; }
        line.addEventListener("message", onMessage, { signal: over.signal });
        line.addEventListener("close", lost, { signal: over.signal, once: true });
      };
      hear(socket);
      return () => { over.abort(); clearInterval(looking); };
    },
  };
}

function defaultEngine(id: CallEngineId, { gateway, voice, host, newId }: EngineParts): CallEngine {
  if (id === "openclaw-live") {
    if (!gateway) throw new CallError("network", "no gateway");
    return createOpenclawLiveEngine({ gateway, voice });
  }
  return (id === "simple" ? createSimpleCallEngine : createClawboxAiLiveEngine)({
    gateway,
    sendTurn: (turn) => host.sendTurn(turn),
    onTurnSettled: (key) => host.onTurnSettled?.(key),
    newId,
  });
}

type Failure = { code: CallErrorCode; detail?: string };

interface LiveCall {
  /** Its name at the box, and how many ids were made under it. */
  id: string;
  ids: number;
  sessionKey: string;
  engineId: CallEngineId;
  engine: CallEngine | null;
  mic: MediaStream | null;
  output: HTMLAudioElement;
  tones: CallTones;
  abort: AbortController;
  line: NonNullable<ReturnType<typeof claimCallLine>>;
  muted: boolean;
  silenceMinutes: number;
  /** Of the line that is up. */
  silence: SilenceWatch | null;
  startedAt: number;
  /** It got as far as listening: only then is there a call to put a card up for. */
  connected: boolean;
  /** It listens: not while it connects, first or again, and not once the line of a pause is closed. */
  up: boolean;
  /** Since when it is paused. */
  pausedAt: number | null;
  /** The engines that were up as a pause began: work of any of them can still go on. */
  pausedEngines: Set<CallEngine | null>;
  /** The ones of them whose turn may have asked for a pause: that it is paused is no news once the call goes on, however late it is said. */
  pausedBy: Set<CallEngine | null>;
  /** What was said before the last pause. */
  before: EndedCall["lines"];
  /** What the assistant answered while nobody listened. */
  results: { text: string; shown?: boolean }[];
  /** The runs whose answer is or was among them: engines of earlier pauses can still hear it once it is told. */
  answered: Set<string>;
  /** Which conversation it was in as the pause began (`conversationNow`). */
  pausedIn: Promise<string | null | undefined> | null;
  /** The other side has heard of the pause. */
  closing: Promise<void>;
  goOn: () => void;
  /** The screen that is shared, and whether the browser is still asking for one. */
  screen: DisplayShare | null;
  choosing: object | null;
  /** The owner asked for the end: they are heard no more, and only the goodbye is waited for. */
  leaving: boolean;
  /** How many lines there were when an end was refused because the owner had only said goodbye. */
  askedBackAt: number | null;
  lines: EndedCall["lines"];
  cleanups: (() => void)[];
  /** Of the line alone, which a pause closes. */
  lineCleanups: (() => void)[];
}

/** What was said so far: by an engine that puts it together itself, or in the finished lines it reported. */
const saidIn = (call: LiveCall): EndedCall["lines"] => [...call.before, ...(call.engine?.heard?.() ?? call.lines)];

/** After a pause, how long the last session may take to be closed at the other side: that takes one at a time. */
const CLOSING_WAIT_MS = 5_000;
/** And how long a gateway that went away meanwhile, with a phone in a pocket, has to be back. */
const GATEWAY_BACK_MS = 10_000;
/** And how long it may take to say which conversation this is. */
const SAME_CONVERSATION_WAIT_MS = 4_000;
const sleep = (ms: number) => new Promise<void>((resolve) => { setTimeout(resolve, ms); });

/** For this long after a request to end the call a "bye" is part of it: an assistant's turn may take that long. */
const REQUEST_STANDS_MS = 30_000;

/**
 * Whether the owner's last words are a goodbye and nothing more, whatever the
 * assistant has said since. Not when they are the first since the page said so
 * (`askedBackAt`): "yes, bye" is the answer to "shall I end the call?". And not
 * when what they said just before asks for the end: "you may disconnect us",
 * "disconnecting now", "bye!".
 */
function onlySaidGoodbye(call: LiveCall): boolean {
  const { askedBackAt } = call;
  const lines = saidIn(call);
  const [from, to] = lastOwnerTurn(lines, lines.length);
  const isAnswer = askedBackAt !== null && from >= askedBackAt
    && !lines.slice(askedBackAt, from).some((line) => line.role === "user");
  const [before, beforeTo] = lastOwnerTurn(lines, from);
  const justBefore = lines.slice(before, beforeTo).filter((line) => lines[to - 1].at - line.at <= REQUEST_STANDS_MS);
  const words = (said: EndedCall["lines"]) => said.map((line) => line.text).join(" ");
  return !isAnswer && !speaksOfEndingCall(words(justBefore)) && saysOnlyGoodbye(words(lines.slice(from, to)));
}

/** From where to where the owner spoke last, before line `end`. */
function lastOwnerTurn(lines: EndedCall["lines"], end: number): [from: number, to: number] {
  const to = lines.slice(0, end).findLastIndex((line) => line.role === "user") + 1;
  return [lines.slice(0, to).findLastIndex((line) => line.role !== "user") + 1, to];
}

export function useCall(options: UseCallOptions): CallControls {
  const [state, dispatch] = useReducer(callReducer, IDLE_CALL);
  const [engine, setEngine] = useState<CallEngineId | null>(null);
  const [fullDuplex, setFullDuplex] = useState(true);
  const [sayHello, setSayHello] = useState(false);
  const [pausesSoon, setPausesSoon] = useState(false);
  const [secondsLeft, setSecondsLeft] = useState<number | null>(null);
  const [failure, setFailure] = useState<CallControls["failure"]>(null);
  const [about, setAbout] = useState<string | null>(null);
  const [sharing, setSharing] = useState(false);
  const [words] = useState(createLiveWords);
  const callRef = useRef<LiveCall | null>(null);
  /** How often each conversation was cleared or closed on this page: a call that is over can still have something to send. */
  const clearedRef = useRef(new Map<string, number>());
  const phaseRef = useRef(state.phase);
  const optionsRef = useRef(options);
  useLayoutEffect(() => {
    optionsRef.current = options;
    phaseRef.current = state.phase;
  });

  const finish = useCallback((how: { reason: CallEndReason; cleared?: boolean } | { code: CallErrorCode; detail?: string }) => {
    const call = callRef.current;
    if (!call) return;
    callRef.current = null;
    setAbout(null);
    // The order is the contract: the microphone, the line, the sound, and only
    // then the goodbye to the gateway, which `stop` sends and nothing waits for.
    for (const track of call.mic?.getTracks() ?? []) track.stop();
    call.screen?.stop();
    call.screen = null;
    setSharing(false);
    const failed = "code" in how;
    void call.engine?.stop(failed ? "error" : how.cleared ? "cleared" : how.reason === "pagehide" ? "pagehide" : "hangup").catch(() => {}).then(() => optionsRef.current.host.onClosed?.(call.engineId));
    call.abort.abort();
    for (const cleanup of [...call.cleanups, ...call.lineCleanups]) cleanup();
    call.output.pause();
    call.output.srcObject = null;
    call.output.remove();
    call.line.release();
    words.end();
    const at = Date.now();
    setSayHello(false);
    if (failed) {
      setFailure({ code: how.code, detail: how.detail });
      dispatch({ type: "fail", at, code: how.code, detail: how.detail });
    } else {
      dispatch({ type: "end", at, reason: how.reason });
    }
    if (call.connected) {
      optionsRef.current.host.onEnded({
        sessionKey: call.sessionKey,
        engine: call.engineId,
        // Each part of a paused call is filed under an id of its own: what the page heard is the whole of it.
        voiceSessionId: call.before.length ? null : call.engine?.voiceSessionId ?? null,
        startedAt: call.startedAt,
        durationMs: Math.max(0, at - call.startedAt),
        lines: saidIn(call),
        ...(!failed && how.reason === "pause_limit" ? { pausedOut: true } : {}),
      });
    }
    // Last: the microphone is closed, and nothing waits for it.
    call.tones.end();
  }, [words]);

  /** The line of a paused call, let go of in the order of `finish`. The call itself stays, and with it the page's one line. */
  const closeLine = useCallback((call: LiveCall) => {
    if (callRef.current !== call || !call.up) return;
    call.up = false;
    for (const track of call.mic?.getTracks() ?? []) track.stop();
    call.mic = null;
    words.pause();
    call.before = saidIn(call);
    call.lines = [];
    const { engine, engineId } = call;
    call.engine = null;
    call.closing = (engine?.stop("paused") ?? Promise.resolve()).catch(() => {}).then(() => optionsRef.current.host.onClosed?.(engineId));
    for (const cleanup of call.lineCleanups.splice(0)) cleanup();
    call.output.pause();
    call.output.srcObject = null;
    call.line.pause(call.goOn);
  }, [words]);

  /** The owner asked in words, and is heard no more: a short last word of the assistant's, and then `after`. */
  const lastWord = useCallback((call: LiveCall, said: string, after: () => void) => {
    const { engine } = call;
    for (const track of call.mic?.getAudioTracks() ?? []) track.enabled = false;
    engine?.setMuted(true);
    let timer: ReturnType<typeof setTimeout>;
    const patience = new Promise<void>((resolve) => { timer = setTimeout(resolve, CALL_GOODBYE_MS); });
    void Promise.race([engine?.goodbye?.(said), patience])
      .catch(() => { /* a last word that could not be said holds nothing up */ })
      .then(() => {
        clearTimeout(timer);
        if (callRef.current === call && call.engine === engine) after();
      });
  }, []);

  /** The owner asked in words for the end: a short goodbye, and then the one way out. */
  const leave = useCallback(() => {
    const call = callRef.current;
    if (!call || call.leaving) return;
    if (!call.up || call.pausedAt !== null || !call.engine?.goodbye) { finish({ reason: "hangup" }); return; }
    call.leaving = true;
    lastWord(call, optionsRef.current.goodbye ?? "", () => finish({ reason: "hangup" }));
  }, [finish, lastWord]);

  /** A press is silent at once, and the screen says it; so is a pause nobody asked for. Asked for in words, the assistant answers with one. */
  const putOnPause = useCallback((asked: "press" | "silence" | "words" | "assistant"): boolean => {
    const call = callRef.current;
    if (!call?.up || call.leaving || call.pausedAt !== null) return false;
    const at = Date.now();
    call.pausedAt = at;
    call.pausedIn = optionsRef.current.host.conversationNow?.(call.sessionKey).catch(() => null) ?? null;
    call.pausedEngines.add(call.engine);
    // Nobody says which turn it was.
    if (asked === "assistant") for (const engine of call.pausedEngines) call.pausedBy.add(engine);
    setSayHello(false);
    dispatch({ type: "pause" });
    const overdue = setTimeout(() => { if (callRef.current === call && call.pausedAt === at) finish({ reason: "pause_limit" }); }, CALL_PAUSE_MAX_MS);
    call.cleanups.push(() => clearTimeout(overdue));
    if (asked === "press" || asked === "silence" || !call.engine?.goodbye) closeLine(call);
    else lastWord(call, optionsRef.current.pausedWord ?? "", () => closeLine(call));
    return true;
  }, [closeLine, finish, lastWord]);

  /** True when a screen was shared until now, or was being chosen: what is chosen after a stop is not shared. */
  const unshare = useCallback((call: LiveCall | null): boolean => {
    if (!call) return false;
    const choosing = call.choosing !== null;
    call.choosing = null;
    if (!call.screen) return choosing;
    call.screen.stop();
    call.screen = null;
    setSharing(false);
    call.engine?.screenShared?.(false);
    return true;
  }, []);

  const shareScreen = useCallback(() => {
    const call = callRef.current;
    if (!call?.up || call.leaving || call.pausedAt !== null || call.screen || call.choosing) return;
    const choice = call.choosing = {};
    void shareDisplay(() => unshare(call)).then((screen) => {
      // Chosen after the call was over, or after a stop: nobody else can reach this one.
      if (callRef.current !== call || call.leaving || call.choosing !== choice) { screen.stop(); return; }
      call.screen = screen;
      setSharing(true);
      call.engine?.screenShared?.(true);
    }, () => { /* they chose nothing, or the browser may not */ }).then(() => { if (call.choosing === choice) call.choosing = null; });
  }, [unshare]);

  /** A press on Call that cannot even begin: the reason, and no line held. */
  const refuse = useCallback((code: CallErrorCode, detail?: string) => {
    const at = Date.now();
    setFailure({ code, detail });
    dispatch({ type: "press", at });
    dispatch({ type: "fail", at, code });
  }, []);

  const start = useCallback((rangAbout?: string) => {
    if (callRef.current || phaseRef.current !== "idle") return;
    const { allowed, engine: engineId, reason, reasonDetail, host, voice, silenceMinutes = 0, createEngine } = optionsRef.current;
    if (!allowed) return;
    setFailure(null);
    if (readCaptureAvailability() === "insecure") { refuse("insecure"); return; }
    if (!engineId) { refuse(reason ?? "no_engine", reasonDetail ?? undefined); return; }
    if (typeof navigator.mediaDevices?.getUserMedia !== "function") { refuse("mic_denied"); return; }
    const line = claimCallLine();
    if (!line) { refuse("busy"); return; }
    setAbout(rangAbout ?? null);

    const startedAt = Date.now();
    const output = new Audio();
    output.autoplay = true;
    const call: LiveCall = {
      id: uuid(),
      ids: 0,
      sessionKey: host.sessionKey(),
      engineId,
      engine: null,
      mic: null,
      output,
      tones: createCallTones(),
      abort: new AbortController(),
      line,
      muted: false,
      silenceMinutes,
      silence: null,
      startedAt,
      connected: false,
      up: false,
      pausedAt: null,
      pausedEngines: new Set(),
      pausedBy: new Set(),
      before: [],
      results: [],
      answered: new Set(),
      pausedIn: null,
      closing: Promise.resolve(),
      screen: null,
      choosing: null,
      goOn: () => {
        if (!mine() || call.pausedAt === null) return;
        // A computer that slept through the end of the pause.
        if (Date.now() - call.pausedAt >= CALL_PAUSE_MAX_MS) { finish({ reason: "pause_limit" }); return; }
        closeLine(call); // its last word may still be being said
        call.pausedAt = null;
        line.pause(null);
        dispatch({ type: "resume" });
        host.spokenHere?.(call.sessionKey);
        void dial(true);
      },
      leaving: false,
      askedBackAt: null,
      lines: [],
      cleanups: [],
      lineCleanups: [],
    };
    callRef.current = call;
    words.begin({ sessionKey: call.sessionKey, level: () => call.engine?.outputLevel() ?? 0, endsInSilence: () => call.engine?.heard !== undefined });
    setEngine(engineId);
    setSayHello(false);
    setSecondsLeft(null);
    dispatch({ type: "press", at: startedAt });
    const mine = () => callRef.current === call;
    const stopIf = (how: Parameters<typeof finish>[0]) => { if (mine()) finish(how); };

    /** A line that goes while the last word before a pause is said has only gone sooner. */
    const broke = (how: Failure) => { if (mine() && call.pausedAt !== null) closeLine(call); else stopIf(how); };

    const onPageHide = () => stopIf({ reason: "pagehide" });
    window.addEventListener("pagehide", onPageHide);
    call.cleanups.push(() => window.removeEventListener("pagehide", onPageHide));

    host.spokenHere?.(call.sessionKey);
    let speaking = false;
    /** The owner's, in pieces, that is no word so far. */
    let wordless = "";
    const on = (event: CallEvent) => {
      if (!mine()) return;
      switch (event.t) {
        case "state":
          if (event.s !== "listening") setSayHello(false);
          words.voice(event.s === "speaking");
          call.silence?.voice(event.s === "speaking");
          dispatch({ type: "engine", state: event.s });
          return;
        case "transcript":
          // Paused, the owner is heard no more: only the assistant's last word is.
          if (call.pausedAt !== null && event.role === "user") return;
          setSayHello(false);
          if (event.role === "user") {
            words.owner(event.startMs);
            wordless = event.final ? event.text : wordless + event.text;
            const word = hasWords(wordless, event.final);
            if (word) call.silence?.heard();
            if (word || event.final) wordless = "";
            if (event.final || !speaking) host.spokenHere?.(call.sessionKey);
            speaking = !event.final;
          } else if (event.final) words.finish(event.text, event.at);
          else words.hear(event.text, event.startMs);
          if (event.final && event.text) call.lines.push({ role: event.role, text: event.text, at: Date.now() });
          // Here, and not only through the assistant's tool: an agent's turn takes far longer than the voice's "closing it now".
          if (event.final && event.role === "user") {
            if (asksToEndCall(event.text)) leave();
            else if (asksToPauseCall(event.text)) putOnPause("words");
            else if (asksToStopSharing(event.text)) unshare(call);
          }
          return;
        case "greeting": setSayHello(!event.spoken && !call.before.length); return;
        case "error":
          // "End the call" may itself be one sentence too many: the call still ends as it was asked to.
          if (call.leaving && event.code === "chat_limit") finish({ reason: "hangup" });
          else broke({ code: event.code, detail: event.detail });
          return;
        case "closed": if (call.pausedAt !== null) closeLine(call); else finish({ reason: "closed" }); return;
        case "left": setSecondsLeft(event.seconds); return;
        case "usage": return;
      }
    };

    const letGo = host.holdLine?.({ callId: call.id, sessionKey: call.sessionKey }, () => {
      if (!mine() || call.leaving) return true;
      if (onlySaidGoodbye(call)) {
        call.askedBackAt = saidIn(call).length;
        return false;
      }
      leave();
      return true;
    }, () => {
      if (!mine()) return false;
      if (call.pausedAt === null) return putOnPause("assistant");
      // The owner was quicker: that it is paused is no news from this turn either.
      for (const engine of call.pausedEngines) call.pausedBy.add(engine);
      return true;
    }, (what) => {
      if (!mine()) return "not_sharing";
      if (what === "stop") return unshare(call) ? "stopped" : "not_sharing";
      if (!call.screen) return "not_sharing";
      if (!call.up || call.pausedAt !== null || call.leaving) return "paused";
      const picture = call.screen.picture();
      return picture ? { picture } : "no_picture";
    });
    if (letGo) call.cleanups.push(letGo);
    const tellResults = () => { if (call.up && call.pausedAt === null) for (const { text, shown } of call.results.splice(0)) call.engine?.tell?.(text, shown); };
    /** What it rang about goes along with the first turn that is sent. */
    let untold = rangAbout;
    /** As the box said it first: a conversation cleared during a pause is not the call's any more. */
    let clears: number | undefined;
    const conversationNow = async () => host.conversationNow?.(call.sessionKey).catch(() => null);
    /** The conversation the call is in. Nobody waits for it but a turn that goes out after the hang-up. */
    let conversation = conversationNow();
    const hasGateway = Boolean(host.socket());
    /** After a pause: the last session is closed, and the gateway there. */
    const lineFree = async () => {
      await Promise.race([call.closing, sleep(CLOSING_WAIT_MS)]);
      const until = Date.now() + GATEWAY_BACK_MS;
      while (hasGateway && mine() && host.socket()?.readyState !== WebSocket.OPEN && Date.now() < until) await sleep(250);
    };
    /** After a pause: whether the conversation was reset meanwhile, also from another device. Not when nobody can tell, nor when it was only begun by then. */
    const wasReset = async () => {
      const [then, today] = await Promise.race([Promise.all([call.pausedIn, conversationNow()]), sleep(SAME_CONVERSATION_WAIT_MS).then(() => [])]);
      return Boolean(then?.trim()) && typeof today === "string" && today !== then;
    };

    /** At the press on Call, and again each time the call goes on after a pause. */
    const dial = async (resumed: boolean) => {
      const dialledAt = resumed ? Date.now() : startedAt;
      const connectTimer = setTimeout(() => {
        // Nobody answered the browser's question about the microphone, or the
        // other side did not pick up: two different things to tell the owner.
        if (!call.up) stopIf(call.mic ? { code: "network", detail: "timeout" } : { code: "mic_denied", detail: "timeout" });
      }, CALL_CONNECT_TIMEOUT_MS);
      // Not once it is paused, though its last word is still being said: a pause has its own limit.
      const longest = setTimeout(() => { if (call.pausedAt === null) stopIf({ reason: "time_limit" }); }, CALL_MAX_MS);
      call.lineCleanups.push(() => {
        clearTimeout(connectTimer);
        clearTimeout(longest);
      });
      const ask = () => host.engineNow?.(call.sessionKey, { engine: call.engineId, signal: call.abort.signal }).catch(() => null) ?? null;
      const free = resumed ? lineFree() : null;
      const asked = free ? free.then(ask) : ask();
      const silenceBefore = call.silenceMinutes;
      const reset = free?.then(wasReset);
      let mic: MediaStream;
      try {
        // Before anything is asked of the gateway: an owner who takes their
        // time over the browser's question must not use up a one-minute secret.
        mic = await navigator.mediaDevices.getUserMedia({
          audio: { echoCancellation: true, noiseSuppression: true, autoGainControl: true },
        });
      } catch {
        stopIf({ code: "mic_denied" });
        return;
      }
      if (!mine()) {
        // Answered after the call was given up: nobody else can reach this stream.
        for (const track of mic.getTracks()) track.stop();
        return;
      }
      call.mic = mic;
      for (const track of mic.getAudioTracks()) {
        track.enabled = !call.muted;
        track.addEventListener("ended", () => broke({ code: "mic_lost" }));
      }
      // Nothing has left the page yet: the engine that hears it is decided here.
      const now = await asked;
      if (!mine()) return;
      if (reset) {
        // Hermes counts instead, and names none.
        const cleared = await reset || (clears !== undefined && now && "clears" in now && now.clears !== undefined && now.clears !== clears);
        if (!mine()) return;
        if (cleared) { finish({ reason: "hangup", cleared: true }); return; }
      }
      if (now && "refused" in now) { finish({ code: now.refused, detail: now.detail }); return; }
      clears ??= now?.clears;
      if (now?.left !== undefined) setSecondsLeft(now.left);
      // Changed while the box answered: its answer may be the older one.
      if (now?.silenceMinutes !== undefined && call.silenceMinutes === silenceBefore) call.silenceMinutes = now.silenceMinutes;
      if (now?.engine) {
        call.engineId = now.engine;
        setEngine(now.engine);
      }
      if (call.engineId === "simple" && now?.missing) host.simpleInstead?.(now.missing);
      const opening = resumed ? undefined : rangAbout;
      // Once for all the tries below. A call the assistant rang for opens with its reason.
      const greeting = opening ? undefined : optionsRef.current.greeting?.(resumed, now?.callerName);

      /**
       * One try at the engine. Null once it listens, or once the call is over;
       * a failure that may pass comes back instead of ending the call when
       * `again`, with everything the try had opened closed.
       */
      const connect = (again: boolean) => new Promise<Failure | null>((resolve) => {
        const line = new AbortController();
        let engine: CallEngine | null = null;
        let given = false;
        let offLost = () => {};
        let giveUp: ReturnType<typeof setTimeout> | undefined;
        const over = () => { clearTimeout(giveUp); offLost(); line.abort(); resolve(null); };
        call.abort.signal.addEventListener("abort", over, { once: true });
        const failed = (how: Failure) => {
          if (given || !mine()) return;
          if (!again || call.up || !liveMayRecover(how)) { broke(how); return; }
          given = true;
          call.abort.signal.removeEventListener("abort", over);
          void engine?.stop("error").catch(() => {});
          output.srcObject = null;
          resolve(how);
          over();
        };
        const ready = () => {
          if (given || !mine() || call.up) return;
          call.connected = call.up = true;
          clearTimeout(connectTimer);
          clearTimeout(giveUp);
          // A pause lets go of the line and hears nothing more of it, but for the answers: those end with the call.
          call.lineCleanups.push(() => { given = true; offLost(); });
          const silence = call.silence = createSilenceWatch({
            limitMs: () => call.silenceMinutes * 60_000,
            // Also what was asked for before a pause: its engine still works on it.
            awaited: () => [...call.pausedEngines, engine].some((one) => one?.awaited?.()),
            hearing: () => engine?.hearing?.() ?? false,
            onSign: setPausesSoon,
            onOver: () => { if (putOnPause("silence")) host.onSilence?.(call.sessionKey, call.silenceMinutes); },
          });
          call.lineCleanups.push(silence.stop);
          dispatch({ type: "ready" });
          // The session after a pause is a new one.
          if (call.screen) engine?.screenShared?.(true);
          resolve(null);
        };
        void (async () => {
          const socket = host.socket();
          if (socket) {
            const onLost = () => failed({ code: "network", detail: "gateway" });
            if (socket.readyState !== WebSocket.OPEN) { onLost(); return; }
            socket.addEventListener("close", onLost);
            offLost = () => socket.removeEventListener("close", onLost);
          }
          if (again && now?.automatic?.simple) {
            const left = Math.max(CALL_LIVE_GIVE_UP_MS - (Date.now() - dialledAt), CALL_LIVE_LEAST_MS);
            giveUp = setTimeout(() => failed({ code: "network", detail: "timeout" }), left);
          }
          const gateway = socket ? gatewayFromSocket(socket, (method, params) => host.request(method, params), () => host.socket()) : null;
          const cleared = clearedRef.current.get(call.sessionKey);
          engine = (createEngine ?? defaultEngine)(call.engineId, {
            gateway,
            voice: now?.voice ?? voice,
            newId: () => `${call.id}-${(call.ids += 1)}`,
            host: {
              ...host,
              sendTurn: async (turn) => {
                // Hung up, and only now sent: not into the conversation that came after this one,
                // nor when the box never said which one this is.
                const gone = () => !now || clearedRef.current.get(call.sessionKey) !== cleared;
                if (!mine()) {
                  // The gateway cannot be told "only if it was not reset": it is asked right before.
                  const [then, today] = gone() ? [null, null] : await Promise.all([conversation, conversationNow()]);
                  // Null on OpenClaw, neither this nor `clears` on Hermes: nobody said which conversation it was.
                  if (then === null || then !== today || (then === undefined && clears === undefined) || gone()) throw new HarnessError("cleared", "The call's conversation is gone.");
                }
                const first = untold ? { rangAbout: untold } : {};
                untold = undefined;
                const live = mine();
                const shared = live && call.screen ? { sharesScreen: true } : {};
                return host.sendTurn({ ...turn, clears, ...first, ...shared }).then((taken) => {
                  // In the call it follows its conversation, as typing does: also into the one this turn began.
                  if (live) conversation = conversationNow();
                  return taken;
                }, (err: unknown) => {
                  // Not told after all: the next turn says it.
                  untold ??= first.rangAbout;
                  // Another window or device cleared the conversation: THIS call is over, not one placed since.
                  if (err instanceof HarnessError && err.code === "cleared") stopIf({ reason: "hangup", cleared: true });
                  const limit = userChatLimitSentence(err instanceof Error ? err.message : "");
                  // A pause ends by its own limit alone: told when the call goes on, as any other answer.
                  if (limit && call.pausedAt !== null) call.results.push({ text: limit });
                  else if (limit) stopIf({ code: "chat_limit", detail: limit });
                  throw err;
                });
              },
            },
          });
          call.engine = engine;
          setFullDuplex(engine.fullDuplex);
          engine.setMuted(call.muted);
          call.tones.hush();
          await engine.start({
            sessionKey: call.sessionKey,
            mic,
            output,
            signal: line.signal,
            opening,
            greeting,
            openingInChat: host.isMain?.(call.sessionKey),
            before: call.before,
            onLateAnswer: (answer, run, shown) => {
              if (!mine() || call.leaving) return false;
              const text = answer === REQUEST_FAILED ? optionsRef.current.requestFailed ?? answer : answer;
              // By what it says and never by when it comes: whatever else is in it is a result.
              const result = call.pausedBy.has(engine) ? withoutPauseWord(text) : text.trim();
              if (!result && text.trim()) return false;
              // Work that goes on over a second pause is heard by the engines of both.
              if (result && !(run && call.answered.has(run))) {
                call.results.push({ text: result, shown });
                if (run) call.answered.add(run);
              }
              tellResults();
              return true;
            },
            on: (event) => {
              if (given) return;
              // The engine says "listening" a moment before `start` resolves;
              // the phases leave `connecting` through `ready` alone.
              if (event.t === "state") ready();
              if (event.t === "error" && !call.up) failed({ code: event.code, detail: event.detail });
              else on(event);
            },
          });
          ready();
          tellResults();
        })().catch((err: unknown) => failed(err instanceof CallError ? { code: err.code, detail: err.detail } : { code: "network" }));
      });

      for (;;) {
        const failure = await connect(Boolean(now?.automatic) && call.engineId === "openclaw-live");
        if (!failure || !mine()) return;
        if (Date.now() - dialledAt + CALL_LIVE_AGAIN_EVERY_MS <= CALL_LIVE_AGAIN_MS) {
          await new Promise((resolve) => { setTimeout(resolve, CALL_LIVE_AGAIN_EVERY_MS); });
          if (!mine()) return;
          continue;
        }
        if (!now?.automatic?.simple) { finish(failure); return; }
        call.engineId = "simple";
        setEngine("simple");
        host.simpleInstead?.("connection", failure.detail);
      }
    };
    void dial(false);
    // The microphone is already asked for: the sound holds nothing up.
    if (mine()) call.tones.dial();
  }, [closeLine, finish, leave, putOnPause, refuse, unshare, words]);

  const hangUp = useCallback(() => finish({ reason: "hangup" }), [finish]);
  const hangUpIn = useCallback((sessionKey: string) => {
    clearedRef.current.set(sessionKey, (clearedRef.current.get(sessionKey) ?? 0) + 1);
    if (callRef.current?.sessionKey === sessionKey) finish({ reason: "hangup", cleared: true });
  }, [finish]);

  const toggleMute = useCallback(() => {
    const call = callRef.current;
    if (!call || call.leaving || call.pausedAt !== null) return;
    call.muted = !call.muted;
    for (const track of call.mic?.getAudioTracks() ?? []) track.enabled = !call.muted;
    call.engine?.setMuted(call.muted);
    dispatch({ type: "mute", muted: call.muted });
  }, []);

  const pause = useCallback(() => { putOnPause("press"); }, [putOnPause]);
  const resume = useCallback(() => callRef.current?.goOn(), []);
  const stopSharing = useCallback(() => { unshare(callRef.current); }, [unshare]);

  const setMinimised = useCallback((minimised: boolean) => dispatch({ type: "minimise", minimised }), []);
  const interrupt = useCallback(() => callRef.current?.engine?.interrupt(), []);
  const outputLevel = useCallback(() => callRef.current?.engine?.outputLevel() ?? 0, []);
  const output = useCallback(() => callRef.current?.output ?? null, []);
  const dismissFailure = useCallback(() => {
    setFailure(null);
    dispatch({ type: "settle" });
  }, []);

  // Changed in Settings while the call is up. A box that does not say changes nothing.
  const { silenceMinutes } = options;
  useEffect(() => { if (callRef.current && silenceMinutes !== undefined) callRef.current.silenceMinutes = silenceMinutes; }, [silenceMinutes]);

  // Whoever presses anything on this page is there, though they say nothing. Before the sign only words count.
  useEffect(() => {
    if (!pausesSoon) return;
    const onPress = () => callRef.current?.silence?.heard();
    // Not as it goes down: without the sign the card's buttons move, and the click would miss the one pressed.
    const presses = ["keydown", "click"] as const;
    for (const press of presses) window.addEventListener(press, onPress, true);
    return () => { for (const press of presses) window.removeEventListener(press, onPress, true); };
  }, [pausesSoon]);

  // The caller signed out, or somebody else signed in: their call is over.
  useEffect(() => {
    // At once and not a render later: their microphone is still open.
    // eslint-disable-next-line react-hooks/set-state-in-effect
    if (!options.allowed) finish({ reason: "signed_out" });
  }, [options.allowed, finish]);

  // The chat that placed the call is gone: closing its window hangs up.
  useEffect(() => () => finish({ reason: "pagehide" }), [finish]);

  const over = state.phase === "ended" || state.phase === "error";
  useEffect(() => {
    if (!over) return;
    const timer = setTimeout(() => dispatch({ type: "settle" }), CALL_SETTLE_MS);
    return () => clearTimeout(timer);
  }, [over]);

  // Space stops the assistant's voice where the crab has to be tapped for it —
  // except where Space already means something: a field, a button, a link.
  const spaceInterrupts = isCallLive(state.phase) && state.phase !== "paused" && !fullDuplex;
  useEffect(() => {
    if (!spaceInterrupts) return;
    const onKey = (event: KeyboardEvent) => {
      if (event.code !== "Space" || event.repeat || event.ctrlKey || event.metaKey || event.altKey) return;
      const at = event.target instanceof Element ? event.target : null;
      if (at?.closest("input, textarea, select, button, a, [contenteditable], [role='button'], [role='textbox']")) return;
      event.preventDefault();
      interrupt();
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [spaceInterrupts, interrupt]);

  return useMemo(
    () => ({
      state, engine, fullDuplex, sayHello, pausesSoon, secondsLeft, failure, about, sharing, words,
      dismissFailure, start, hangUp, hangUpIn, toggleMute, pause, resume, shareScreen, stopSharing, setMinimised, interrupt, outputLevel, output,
    }),
    [state, engine, fullDuplex, sayHello, pausesSoon, secondsLeft, failure, about, sharing, words, dismissFailure, start, hangUp, hangUpIn, toggleMute, pause, resume, shareScreen, stopSharing, setMinimised, interrupt, outputLevel, output],
  );
}
