"use client";

import { useCallback, useLayoutEffect, useMemo, useRef, useState, useSyncExternalStore } from "react";
import CallCard from "@/components/CallCard";
import CallEndedCard from "@/components/CallEndedCard";
import { PhoneIcon } from "@/components/CallParts";
import CallScreen from "@/components/CallScreen";
import { useCall, type CallHost } from "@/hooks/useCall";
import { askCallReadiness, useCallReadiness } from "@/hooks/useCallReadiness";
import { CALL_LIVE_AGAIN_EVERY_MS, CALL_LIVE_AGAIN_MS } from "@/lib/call/call-state";
import { callLinesFromHistory, type CallLine, type EndedCall } from "@/lib/call/ended-call";
import { DEFAULT_CALL_VOICE } from "@/lib/call/engine";
import { holdCallLine } from "@/lib/call/hold-line";
import { liveMayReturn, type CallReadiness } from "@/lib/call/pick";
import { readCaptureAvailability } from "@/lib/chat-voice-input";
import type { ChatMessage } from "@/lib/chat-history-cache";
import type { HarnessAdapter, TurnRequest } from "@/lib/harness/transport";
import { useTr } from "@/lib/i18n-floor";

/**
 * "Call your assistant", as a chat uses it: a button for its composer, the view
 * of the call that is up, and the cards of the calls that were. Both chats —
 * the desktop's popup and the full page — mount this one hook; everything a
 * call does is behind `useCall`.
 */

/** Phones, upright and on their side; everything else gets the floating card. */
const PHONE_QUERY = "(max-width: 768px), (max-height: 500px) and (pointer: coarse)";

function subscribePhone(onChange: () => void): () => void {
  const query = window.matchMedia?.(PHONE_QUERY);
  query?.addEventListener?.("change", onChange);
  return () => query?.removeEventListener?.("change", onChange);
}
const readPhone = () => window.matchMedia?.(PHONE_QUERY)?.matches ?? false;

/** The box answers from what it holds; one that does not is not waited for with a call on the line. */
const ENGINE_NOW_MS = 5_000;

const noSubscription = () => () => {};
/** The microphone exists here at all: https, or the box's own screen. Never changes while the page lives. */
const readCanCall = () => readCaptureAvailability() === "ok";

export interface ChatCallOptions {
  /** The box's owner, confirmed. Nobody else has a call button. */
  isOwner: boolean;
  /** The chat knows its harness and is on screen. */
  ready: boolean;
  /** The conversation on screen, for the button; the call itself reads `host.sessionKey()`. */
  activeKey: string;
  /** What the chat shows, for the place of a finished call's card in it. */
  messages: readonly ChatMessage[];
  adapter: HarnessAdapter;
  sessionKey: () => string;
  socket: () => WebSocket | null;
  request: (method: string, params: unknown) => Promise<unknown>;
  /** Read the conversation again: a turn of the call has settled in it. */
  reload: () => void;
  /** Back to the newest line, as after a typed send: what the owner says and their hanging up are theirs too. */
  scrollToBottom: () => void;
  /** What the chat's own turns go out with (provider, model, reasoning), read when a turn of the call is sent. */
  turnOptions?: () => Pick<TurnRequest, "provider" | "model" | "reasoning">;
}

export interface ChatCall {
  /** Whether a Call button belongs in the header. */
  available: boolean;
  /** A call is up, or its end is still on screen: the button waits. */
  busy: boolean;
  label: string;
  start: () => void;
  /**
   * The chat is deleting or clearing this conversation: a call placed in it
   * ends, and the cards of earlier ones go with it, unless `keepCards`: a
   * clearing that may still fail leaves the conversation on screen. True when
   * a call ever was placed in it: what it asked for may still be running.
   */
  hangUpIn: (sessionKey: string, keepCards?: boolean) => boolean;
  view: React.ReactNode;
  /** The cards of the calls that ended after message `index` and before the next; -1 for before them all. */
  cardsAfter: (index: number) => React.ReactNode;
}

/** Which message each finished call comes after, by the clock. */
export function placeEndedCalls<Call extends EndedCall>(messages: readonly Pick<ChatMessage, "timestamp">[], calls: readonly Call[]): Map<number, Call[]> {
  const places = new Map<number, Call[]>();
  for (const call of calls) {
    const endedAt = call.startedAt + call.durationMs;
    let index = -1;
    messages.forEach((message, i) => { if (message.timestamp <= endedAt) index = i; });
    places.set(index, [...(places.get(index) ?? []), call]);
  }
  return places;
}

export function useChatCall(options: ChatCallOptions): ChatCall {
  const tr = useTr();
  const optionsRef = useRef(options);
  useLayoutEffect(() => { optionsRef.current = options; });
  const { isOwner, ready, activeKey, messages } = options;

  const canCall = useSyncExternalStore(noSubscription, readCanCall, () => false);
  const phone = useSyncExternalStore(subscribePhone, readPhone, () => false);
  const readiness = useCallReadiness({ enabled: isOwner && ready && canCall, sessionKey: activeKey });
  const readinessRef = useRef(readiness);
  useLayoutEffect(() => { readinessRef.current = readiness; });
  /** With the name the call was placed to: another tab may belong to another assistant. */
  const [ended, setEnded] = useState<(EndedCall & { name: string })[]>([]);
  const [called, setCalled] = useState("ClawBox");
  const calledRef = useRef(called);
  const calledIn = useRef(new Set<string>());

  const host = useMemo<CallHost>(() => ({
    sessionKey: () => optionsRef.current.sessionKey(),
    socket: () => optionsRef.current.socket(),
    request: (method, params) => optionsRef.current.request(method, params),
    sendTurn: async ({ text, idempotencyKey, sessionKey, clears }) => {
      // The header's picks are the conversation's on screen: once the owner has
      // moved on, the call's own goes by what its session already holds.
      const onScreen = optionsRef.current.sessionKey() === sessionKey;
      const picks = onScreen ? optionsRef.current.turnOptions?.() : undefined;
      if (onScreen) optionsRef.current.scrollToBottom();
      const result = await optionsRef.current.adapter.sendTurn({ text, attachments: [], idempotencyKey, sessionKey, ownRun: true, callerSpeaks: true, clears, ...picks });
      return result.acknowledgedOnly ? { acknowledged: true } : { acknowledged: false, text: result.text };
    },
    engineNow: async (sessionKey, { engine: onButton, signal }) => {
      const until = Date.now() + CALL_LIVE_AGAIN_MS;
      // While the box does not say, what the button was told on Automatic stands.
      const held = readinessRef.current?.preference === "auto" ? readinessRef.current : null;
      let now: CallReadiness | null = null;
      let known: CallReadiness | null;
      for (;;) {
        const stop = new AbortController();
        const timer = setTimeout(() => stop.abort(), Math.min(ENGINE_NOW_MS, until - Date.now()));
        const hungUp = () => stop.abort();
        signal.addEventListener("abort", hungUp, { once: true });
        now = (await askCallReadiness(sessionKey, { signal: stop.signal })) ?? now;
        clearTimeout(timer);
        signal.removeEventListener("abort", hungUp);
        known = now ?? held;
        if (!known) return null;
        // Automatic, about to place a simple call for a reason that may pass: the box is asked again first.
        // Or about to refuse the call: a box without a simple engine has nothing else to offer.
        const again = liveMayReturn(known.liveMissing) && (known.engine ?? (known.reason ? null : onButton)) !== "openclaw-live";
        if (!again || Date.now() + CALL_LIVE_AGAIN_EVERY_MS >= until) break;
        await new Promise((resolve) => { setTimeout(resolve, CALL_LIVE_AGAIN_EVERY_MS); });
        if (signal.aborted) return null;
      }
      if (now && !now.engine && now.reason) return { refused: now.reason };
      // Still asking its gateway: an engine chosen by name is the one to try.
      const engine = now?.engine ?? (known.preference === "auto" ? undefined : known.preference);
      return {
        engine, voice: known.voice, clears: now?.clears, missing: now ? now.liveMissing : known.liveMissing && "no_answer",
        ...(known.preference === "auto" ? { automatic: { simple: known.available.simple } } : {}),
      };
    },
    simpleInstead: (why, detail) => {
      void fetch("/setup-api/call/readiness", {
        method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ why, detail }),
      }).catch(() => { /* only a line in the log */ });
    },
    holdLine: holdCallLine,
    // Only the conversation on screen is read again; another one is read when it is opened.
    onTurnSettled: (key) => { if (optionsRef.current.sessionKey() === key) optionsRef.current.reload(); },
    onEnded: (call) => {
      setEnded((prev) => [...prev, { ...call, name: calledRef.current }]);
      if (optionsRef.current.sessionKey() === call.sessionKey) optionsRef.current.scrollToBottom();
    },
  }), []);

  const call = useCall({
    allowed: isOwner,
    engine: readiness?.engine ?? null,
    voice: readiness?.voice ?? DEFAULT_CALL_VOICE,
    goodbye: tr("call.goodbye", "Goodbye!"),
    host,
  });

  const loadTranscript = useCallback(async (which: EndedCall): Promise<CallLine[]> => {
    // Only a live call is filed under an id of its own; a simple one IS the
    // chat's turns, and the page heard every one of them.
    if (which.engine !== "openclaw-live") return which.lines;
    return callLinesFromHistory(await optionsRef.current.request("chat.history", { sessionKey: which.sessionKey, limit: 200 }), which);
  }, []);

  const name = readiness?.assistantName ?? "ClawBox";
  const { start, hangUpIn } = call;
  const startCall = useCallback(() => {
    calledIn.current.add(optionsRef.current.sessionKey());
    calledRef.current = name;
    setCalled(name);
    start();
  }, [name, start]);
  const endIn = useCallback((key: string, keepCards = false) => {
    hangUpIn(key);
    if (!keepCards) setEnded((prev) => prev.filter((one) => one.sessionKey !== key));
    return calledIn.current.has(key);
  }, [hangUpIn]);
  const places = useMemo(
    () => placeEndedCalls(messages, ended.filter((one) => one.sessionKey === activeKey)),
    [messages, ended, activeKey],
  );
  const label = tr("call.start", "Call {name}", { name });

  return {
    available: isOwner && ready && canCall && Boolean(readiness?.engine),
    busy: call.state.phase !== "idle",
    label,
    start: startCall,
    hangUpIn: endIn,
    view: phone ? <CallScreen call={call} name={called} /> : <CallCard call={call} name={called} />,
    cardsAfter: (index) => places.get(index)?.map((one) => (
      <CallEndedCard key={one.startedAt} call={one} name={one.name} loadTranscript={loadTranscript} />
    )) ?? null,
  };
}

/** The header's Call button. `size` is the finger target on a phone; without one it is a desktop header icon. */
export function CallButton({ call, large = false }: {
  call: ChatCall;
  /** A phone's composer: a thumb's 44px, as the microphone beside it. */
  large?: boolean;
}) {
  if (!call.available) return null;
  return (
    <button
      type="button"
      onClick={call.start}
      disabled={call.busy}
      aria-label={call.label}
      title={call.label}
      data-testid="chat-call"
      className="chat-tool chat-call"
      style={large ? { width: 44, height: 44, borderRadius: 12 } : undefined}
    >
      <PhoneIcon size={large ? 21 : 18} />
    </button>
  );
}
