"use client";

import { useCallback, useEffect, useLayoutEffect, useMemo, useReducer, useRef, useState } from "react";
import {
  CALL_CONNECT_TIMEOUT_MS,
  CALL_GOODBYE_MS,
  CALL_LIVE_AGAIN_EVERY_MS,
  CALL_LIVE_AGAIN_MS,
  CALL_LIVE_GIVE_UP_MS,
  CALL_LIVE_LEAST_MS,
  CALL_MAX_MS,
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
} from "@/lib/call/engine";
import { createClawboxAiLiveEngine } from "@/lib/call/engine-clawbox-ai-live";
import { createOpenclawLiveEngine, liveMayRecover } from "@/lib/call/engine-openclaw-live";
import { createSimpleCallEngine } from "@/lib/call/engine-simple";
import { asksToEndCall, saysOnlyGoodbye, speaksOfEndingCall } from "@/lib/call/end-request";
import { createLiveWords, type LiveWords } from "@/lib/call/live-words";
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
 */

export interface EngineNow {
  engine?: CallEngineId;
  voice: CallVoice;
  clears?: number;
  automatic?: { simple: boolean };
  missing?: CallLiveMissing;
  left?: number;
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
   * live seconds the plan has.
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
   * when the call goes on.
   */
  holdLine?(call: { callId: string; sessionKey: string }, onEndAsked: () => boolean): () => void;
  /** Whether it is the owner's main conversation, where the box itself puts what the assistant rang about. */
  isMain?(sessionKey: string): boolean;
  /** The call begins, or its caller begins to speak in it: from now on what is asked for in `sessionKey` is asked for on this page's desktop. */
  spokenHere?(sessionKey: string): void;
  /** A turn the call sent has settled in `sessionKey`. */
  onTurnSettled?(sessionKey: string): void;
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
  /** What an engine that speaks given words says when the owner asked for the end. */
  goodbye?: string;
  host: CallHost;
  /** Test seam. */
  createEngine?: (id: CallEngineId, parts: EngineParts) => CallEngine;
}

export interface EngineParts {
  gateway: CallGateway | null;
  voice: CallVoice;
  host: CallHost;
}

export interface CallControls {
  state: CallState;
  engine: CallEngineId | null;
  fullDuplex: boolean;
  /** The assistant waits for the owner's first words: the screen says so. */
  sayHello: boolean;
  /** How long a call through ClawBox AI may still go on, as last counted there; null on the others. */
  secondsLeft: number | null;
  /** The last failure, until the owner closes it or calls again: 1.5 s is no time to read a sentence. */
  failure: { code: CallErrorCode; detail?: string } | null;
  /** What the assistant rang about, while the call it was answered with is up. */
  about: string | null;
  /** What the assistant says, as it says it. */
  words: LiveWords;
  dismissFailure(): void;
  /** `about`: the owner has answered a call of the assistant's, which was about this. */
  start(about?: string): void;
  hangUp(): void;
  /** That conversation is being deleted: a call placed in it ends, any other goes on. */
  hangUpIn(sessionKey: string): void;
  toggleMute(): void;
  setMinimised(minimised: boolean): void;
  interrupt(): void;
  outputLevel(): number;
  /** The sound's own element, for the Speaker button. */
  output(): HTMLAudioElement | null;
}

/** A call's events and requests over the chat's socket, seen before the chat filters them by conversation. */
export function gatewayFromSocket(socket: WebSocket, request: CallHost["request"]): CallGateway {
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
      socket.addEventListener("message", onMessage);
      return () => socket.removeEventListener("message", onMessage);
    },
  };
}

function defaultEngine(id: CallEngineId, { gateway, voice, host }: EngineParts): CallEngine {
  if (id === "openclaw-live") {
    if (!gateway) throw new CallError("network", "no gateway");
    return createOpenclawLiveEngine({ gateway, voice });
  }
  return (id === "simple" ? createSimpleCallEngine : createClawboxAiLiveEngine)({
    gateway,
    sendTurn: (turn) => host.sendTurn(turn),
    onTurnSettled: (key) => host.onTurnSettled?.(key),
    newId: uuid,
  });
}

type Failure = { code: CallErrorCode; detail?: string };

interface LiveCall {
  sessionKey: string;
  engineId: CallEngineId;
  engine: CallEngine | null;
  mic: MediaStream | null;
  output: HTMLAudioElement;
  tones: CallTones;
  abort: AbortController;
  line: { release: () => void };
  muted: boolean;
  startedAt: number;
  /** It got as far as listening: only then is there a call to put a card up for. */
  connected: boolean;
  /** The owner asked for the end: they are heard no more, and only the goodbye is waited for. */
  leaving: boolean;
  /** How many lines there were when an end was refused because the owner had only said goodbye. */
  askedBackAt: number | null;
  lines: EndedCall["lines"];
  cleanups: (() => void)[];
}

/** What was said so far: by an engine that puts it together itself, or in the finished lines it reported. */
const saidIn = (call: LiveCall): EndedCall["lines"] => call.engine?.heard?.() ?? call.lines;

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
  const [secondsLeft, setSecondsLeft] = useState<number | null>(null);
  const [failure, setFailure] = useState<CallControls["failure"]>(null);
  const [about, setAbout] = useState<string | null>(null);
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
    const failed = "code" in how;
    void call.engine?.stop(failed ? "error" : how.cleared ? "cleared" : how.reason === "pagehide" ? "pagehide" : "hangup").catch(() => {}).then(() => optionsRef.current.host.onClosed?.(call.engineId));
    call.abort.abort();
    for (const cleanup of call.cleanups) cleanup();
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
        voiceSessionId: call.engine?.voiceSessionId ?? null,
        startedAt: call.startedAt,
        durationMs: Math.max(0, at - call.startedAt),
        lines: saidIn(call),
      });
    }
    // Last: the microphone is closed, and nothing waits for it.
    call.tones.end();
  }, [words]);

  /** The owner asked in words for the end: a short goodbye, and then the one way out. */
  const leave = useCallback(() => {
    const call = callRef.current;
    if (!call || call.leaving) return;
    if (!call.connected || !call.engine?.goodbye) { finish({ reason: "hangup" }); return; }
    call.leaving = true;
    for (const track of call.mic?.getAudioTracks() ?? []) track.enabled = false;
    call.engine.setMuted(true);
    let timer: ReturnType<typeof setTimeout>;
    const patience = new Promise<void>((resolve) => { timer = setTimeout(resolve, CALL_GOODBYE_MS); });
    void Promise.race([call.engine.goodbye(optionsRef.current.goodbye ?? ""), patience])
      .catch(() => { /* a goodbye that could not be said holds nothing up */ })
      .then(() => {
        clearTimeout(timer);
        if (callRef.current === call) finish({ reason: "hangup" });
      });
  }, [finish]);

  /** A press on Call that cannot even begin: the reason, and no line held. */
  const refuse = useCallback((code: CallErrorCode, detail?: string) => {
    const at = Date.now();
    setFailure({ code, detail });
    dispatch({ type: "press", at });
    dispatch({ type: "fail", at, code });
  }, []);

  const start = useCallback((rangAbout?: string) => {
    if (callRef.current || phaseRef.current !== "idle") return;
    const { allowed, engine: engineId, reason, reasonDetail, host, voice, createEngine } = optionsRef.current;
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
      sessionKey: host.sessionKey(),
      engineId,
      engine: null,
      mic: null,
      output,
      tones: createCallTones(),
      abort: new AbortController(),
      line,
      muted: false,
      startedAt,
      connected: false,
      leaving: false,
      askedBackAt: null,
      lines: [],
      cleanups: [],
    };
    callRef.current = call;
    words.begin({ sessionKey: call.sessionKey, level: () => call.engine?.outputLevel() ?? 0, endsInSilence: () => call.engine?.heard !== undefined });
    setEngine(engineId);
    setSayHello(false);
    setSecondsLeft(null);
    dispatch({ type: "press", at: startedAt });
    const mine = () => callRef.current === call;
    const stopIf = (how: Parameters<typeof finish>[0]) => { if (mine()) finish(how); };

    const connectTimer = setTimeout(() => {
      // Nobody answered the browser's question about the microphone, or the
      // other side did not pick up: two different things to tell the owner.
      if (!call.connected) stopIf(call.mic ? { code: "network", detail: "timeout" } : { code: "mic_denied", detail: "timeout" });
    }, CALL_CONNECT_TIMEOUT_MS);
    const longest = setTimeout(() => stopIf({ reason: "time_limit" }), CALL_MAX_MS);
    const onPageHide = () => stopIf({ reason: "pagehide" });
    window.addEventListener("pagehide", onPageHide);
    call.cleanups.push(() => {
      clearTimeout(connectTimer);
      clearTimeout(longest);
      window.removeEventListener("pagehide", onPageHide);
    });

    host.spokenHere?.(call.sessionKey);
    let speaking = false;
    const on = (event: CallEvent) => {
      if (!mine()) return;
      switch (event.t) {
        case "state":
          if (event.s !== "listening") setSayHello(false);
          words.voice(event.s === "speaking");
          dispatch({ type: "engine", state: event.s });
          return;
        case "transcript":
          setSayHello(false);
          if (event.role === "user") {
            if (event.final || !speaking) host.spokenHere?.(call.sessionKey);
            speaking = !event.final;
          } else if (event.final) words.finish(event.text, event.at);
          else words.hear(event.text, event.startMs);
          if (event.final && event.text) call.lines.push({ role: event.role, text: event.text, at: Date.now() });
          // Here, and not only through the assistant's tool: an agent's turn takes far longer than the voice's "closing it now".
          if (event.final && event.role === "user" && asksToEndCall(event.text)) leave();
          return;
        case "greeting": setSayHello(!event.spoken); return;
        case "error":
          // "End the call" may itself be one sentence too many: the call still ends as it was asked to.
          finish(call.leaving && event.code === "chat_limit" ? { reason: "hangup" } : { code: event.code, detail: event.detail });
          return;
        case "closed": finish({ reason: "closed" }); return;
        case "left": setSecondsLeft(event.seconds); return;
        case "usage": return;
      }
    };

    const letGo = host.holdLine?.({ callId: uuid(), sessionKey: call.sessionKey }, () => {
      if (!mine() || call.leaving) return true;
      if (onlySaidGoodbye(call)) {
        call.askedBackAt = saidIn(call).length;
        return false;
      }
      leave();
      return true;
    });
    if (letGo) call.cleanups.push(letGo);
    const asked = host.engineNow?.(call.sessionKey, { engine: engineId, signal: call.abort.signal }).catch(() => null) ?? null;
    const conversationNow = async () => host.conversationNow?.(call.sessionKey).catch(() => null);
    /** The conversation the call is in. Nobody waits for it but a turn that goes out after the hang-up. */
    let conversation = conversationNow();
    void (async () => {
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
        track.addEventListener("ended", () => stopIf({ code: "mic_lost" }));
      }
      // Nothing has left the page yet: the engine that hears it is decided here.
      const now = await asked;
      if (!mine()) return;
      if (now && "refused" in now) { finish({ code: now.refused, detail: now.detail }); return; }
      if (now?.left !== undefined) setSecondsLeft(now.left);
      if (now?.engine) {
        call.engineId = now.engine;
        setEngine(now.engine);
      }
      if (call.engineId === "simple" && now?.missing) host.simpleInstead?.(now.missing);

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
          if (!again || call.connected || !liveMayRecover(how)) { finish(how); return; }
          given = true;
          call.abort.signal.removeEventListener("abort", over);
          void engine?.stop("error").catch(() => {});
          output.srcObject = null;
          resolve(how);
          over();
        };
        const ready = () => {
          if (given || !mine() || call.connected) return;
          call.connected = true;
          clearTimeout(connectTimer);
          clearTimeout(giveUp);
          dispatch({ type: "ready" });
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
            const left = Math.max(CALL_LIVE_GIVE_UP_MS - (Date.now() - startedAt), CALL_LIVE_LEAST_MS);
            giveUp = setTimeout(() => failed({ code: "network", detail: "timeout" }), left);
          }
          const gateway = socket ? gatewayFromSocket(socket, (method, params) => host.request(method, params)) : null;
          const cleared = clearedRef.current.get(call.sessionKey);
          let untold = rangAbout;
          engine = (createEngine ?? defaultEngine)(call.engineId, {
            gateway,
            voice: now?.voice ?? voice,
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
                  if (then === null || then !== today || (then === undefined && now?.clears === undefined) || gone()) throw new HarnessError("cleared", "The call's conversation is gone.");
                }
                const first = untold ? { rangAbout: untold } : {};
                untold = undefined;
                const live = mine();
                return host.sendTurn({ ...turn, clears: now?.clears, ...first }).then((taken) => {
                  // In the call it follows its conversation, as typing does: also into the one this turn began.
                  if (live) conversation = conversationNow();
                  return taken;
                }, (err: unknown) => {
                  // Not told after all: the next turn says it.
                  untold ??= first.rangAbout;
                  // Another window or device cleared the conversation: THIS call is over, not one placed since.
                  if (err instanceof HarnessError && err.code === "cleared") stopIf({ reason: "hangup", cleared: true });
                  const limit = userChatLimitSentence(err instanceof Error ? err.message : "");
                  if (limit) stopIf({ code: "chat_limit", detail: limit });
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
            opening: rangAbout,
            openingInChat: host.isMain?.(call.sessionKey),
            on: (event) => {
              if (given) return;
              // The engine says "listening" a moment before `start` resolves;
              // the phases leave `connecting` through `ready` alone.
              if (event.t === "state") ready();
              if (event.t === "error" && !call.connected) failed({ code: event.code, detail: event.detail });
              else on(event);
            },
          });
          ready();
        })().catch((err: unknown) => failed(err instanceof CallError ? { code: err.code, detail: err.detail } : { code: "network" }));
      });

      for (;;) {
        const failure = await connect(Boolean(now?.automatic) && call.engineId === "openclaw-live");
        if (!failure || !mine()) return;
        if (Date.now() - startedAt + CALL_LIVE_AGAIN_EVERY_MS <= CALL_LIVE_AGAIN_MS) {
          await new Promise((resolve) => { setTimeout(resolve, CALL_LIVE_AGAIN_EVERY_MS); });
          if (!mine()) return;
          continue;
        }
        if (!now?.automatic?.simple) { finish(failure); return; }
        call.engineId = "simple";
        setEngine("simple");
        host.simpleInstead?.("connection", failure.detail);
      }
    })();
    // The microphone is already asked for: the sound holds nothing up.
    if (mine()) call.tones.dial();
  }, [finish, leave, refuse, words]);

  const hangUp = useCallback(() => finish({ reason: "hangup" }), [finish]);
  const hangUpIn = useCallback((sessionKey: string) => {
    clearedRef.current.set(sessionKey, (clearedRef.current.get(sessionKey) ?? 0) + 1);
    if (callRef.current?.sessionKey === sessionKey) finish({ reason: "hangup", cleared: true });
    words.drop((row) => row.sessionKey === sessionKey);
  }, [finish, words]);

  const toggleMute = useCallback(() => {
    const call = callRef.current;
    if (!call || call.leaving) return;
    call.muted = !call.muted;
    for (const track of call.mic?.getAudioTracks() ?? []) track.enabled = !call.muted;
    call.engine?.setMuted(call.muted);
    dispatch({ type: "mute", muted: call.muted });
  }, []);

  const setMinimised = useCallback((minimised: boolean) => dispatch({ type: "minimise", minimised }), []);
  const interrupt = useCallback(() => callRef.current?.engine?.interrupt(), []);
  const outputLevel = useCallback(() => callRef.current?.engine?.outputLevel() ?? 0, []);
  const output = useCallback(() => callRef.current?.output ?? null, []);
  const dismissFailure = useCallback(() => {
    setFailure(null);
    dispatch({ type: "settle" });
  }, []);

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
  const spaceInterrupts = isCallLive(state.phase) && !fullDuplex;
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
      state, engine, fullDuplex, sayHello, secondsLeft, failure, about, words,
      dismissFailure, start, hangUp, hangUpIn, toggleMute, setMinimised, interrupt, outputLevel, output,
    }),
    [state, engine, fullDuplex, sayHello, secondsLeft, failure, about, words, dismissFailure, start, hangUp, hangUpIn, toggleMute, setMinimised, interrupt, outputLevel, output],
  );
}
