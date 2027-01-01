"use client";

import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState, useSyncExternalStore } from "react";
import CallCard from "@/components/CallCard";
import CallEndedCard from "@/components/CallEndedCard";
import { PhoneIcon, useMinutesLeft } from "@/components/CallParts";
import CallScreen, { CALL_BAR_SHARING_SPACE, CALL_BAR_SPACE } from "@/components/CallScreen";
import CallWords from "@/components/CallWords";
import IncomingCall from "@/components/IncomingCall";
import { useCall, type CallHost } from "@/hooks/useCall";
import { askCallReadiness, useCallReadiness } from "@/hooks/useCallReadiness";
import { ringNotOpened, useIncomingCall } from "@/hooks/useIncomingCall";
import { callLinesFromHistory, type CallLine, type EndedCall } from "@/lib/call/ended-call";
import { callGreeting } from "@/lib/call/greeting";
import { CALL_LIVE_AGAIN_EVERY_MS, CALL_LIVE_AGAIN_MS, isCallLive, resumePausedCall } from "@/lib/call/call-state";
import { DEFAULT_CALL_VOICE, type CallEngineId } from "@/lib/call/engine";
import { holdCallLine } from "@/lib/call/hold-line";
import type { SpokenRow } from "@/lib/call/live-words";
import { saySpokenHere } from "@/lib/this-desktop";
import { liveMayReturn, type CallReadiness } from "@/lib/call/pick";
import { readCaptureAvailability } from "@/lib/chat-voice-input";
import type { ChatMessage } from "@/lib/chat-history-cache";
import type { HarnessAdapter, TurnRequest } from "@/lib/harness/transport";
import { useTr } from "@/lib/i18n-floor";
import { useWakePage } from "@/lib/call/wake-listen";
import { CALL_REQUEST_EVENT, CALL_REQUEST_MS, CALL_SETTINGS_CHANGED_EVENT } from "@/lib/ui-events";
import { isOrgMember } from "@/lib/org-mode";
import type { SessionUser } from "@/lib/use-session-user";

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

/** From Answer to a chat that can place the call: the popup opens and its gateway answers. */
export const RING_OPEN_MS = 20_000;

/** The box puts the text of a call that was not taken into the chat a moment after it stops ringing. */
const RING_IN_CHAT_MS = 1_500;

/** The box answers from what it holds; one that does not is not waited for with a call on the line. */
const ENGINE_NOW_MS = 5_000;

const noSubscription = () => () => {};
/** The microphone exists here at all: https, or the box's own screen. Never changes while the page lives. */
const readCanCall = () => readCaptureAvailability() === "ok";

/**
 * Whether the person signed in may call from the chat of `chatUser` (null for
 * the owner's): anyone in their own, but no member of staff. Nobody before the
 * box has said who is there. The server decides again (`callPrincipalOf`).
 */
export function mayCallFrom(viewer: SessionUser | null | undefined, chatUser: string | null): boolean {
  if (!viewer || isOrgMember(viewer)) return false;
  return chatUser === (viewer.isOwner ? null : viewer.username);
}

export interface ChatCallOptions {
  /** `mayCallFrom`: without it there is no call button. */
  mayCall: boolean;
  /** The box's owner, confirmed, in their own chat: the assistant rings nobody else. */
  isOwner: boolean;
  /** The chat knows its harness and is on screen. */
  ready: boolean;
  /** The conversation on screen, for the button; the call itself reads `host.sessionKey()`. */
  activeKey: string;
  /** What the chat shows, for the place of a finished call's card in it. */
  messages: readonly ChatMessage[];
  adapter: HarnessAdapter;
  sessionKey: () => string;
  /** Whether it is the owner's main conversation. */
  isMain?: (sessionKey: string) => boolean;
  socket: () => WebSocket | null;
  request: (method: string, params: unknown) => Promise<unknown>;
  /** Read the conversation again: a turn of the call has settled in it. */
  reload: () => void;
  /** Back to the newest line, as after a typed send: what the owner says and their hanging up are theirs too. */
  scrollToBottom: () => void;
  /** This chat answers the wake phrase (CALL_REQUEST_EVENT): one per page, or one phrase would be several calls. */
  answersRequests?: boolean;
  /** The chat is on screen; `ready` is also false while it is only reconnecting. */
  open?: boolean;
  /** What the chat's own turns go out with (provider, model, reasoning), read when a turn of the call is sent. */
  turnOptions?: () => Pick<TurnRequest, "provider" | "model" | "reasoning">;
  /**
   * The assistant's own calls to the owner ring in this chat, and Answer opens
   * it. One chat of a page has it: the windows of single conversations do not.
   */
  openToAnswer?: () => void;
}

export interface ChatCall {
  /** Whether a Call button belongs in the header. */
  available: boolean;
  /** A call is up, or its end is still on screen: the button waits. */
  busy: boolean;
  label: string;
  /** The label, and the live minutes a call would have where they are counted. */
  title: string;
  start: () => void;
  /**
   * The chat is deleting or clearing this conversation: a call placed in it
   * ends, and the cards of earlier ones go with it, unless `keepCards`: a
   * clearing that may still fail leaves the conversation on screen. True when
   * a call ever was placed in it: what it asked for may still be running.
   */
  hangUpIn: (sessionKey: string, keepCards?: boolean) => boolean;
  /** The owner went to another conversation: a wake phrase that still waits was said to the one before. */
  dropRequest: () => void;
  view: React.ReactNode;
  /**
   * What calls put after message `index` and before the next; -1 for before
   * them all: the cards of those that ended, and what the assistant says in the
   * one that is up.
   */
  cardsAfter: (index: number) => React.ReactNode;
  /** The assistant is saying something in this conversation, or has: it is not an empty one. */
  hasWords: boolean;
}

/** An answer handed to the voice stood in the chat this long before it was read out, at most. */
const ANSWER_BEFORE_MS = 60_000;

/** Whether the conversation has what was said as a message of its own by now: that one stays, and the row goes. */
export function isInChat(row: SpokenRow, messages: readonly Pick<ChatMessage, "role" | "text" | "timestamp">[]): boolean {
  if (row.endedAt === null) return false;
  const from = row.startedAt - (row.filedAt === undefined ? ANSWER_BEFORE_MS : 0);
  return messages.some((message) => message.role === "assistant"
    && (message.timestamp === row.filedAt || (message.timestamp >= from && message.text.trim() === row.text)));
}

/** The line a call leaves that paused by itself. It took no time, and has its place in the chat as a finished call does. */
interface SilenceLine {
  sessionKey: string;
  startedAt: number;
  durationMs: 0;
  silentMinutes: number;
}

/** Which message each finished call comes after, by the clock. */
export function placeEndedCalls<Call extends Pick<EndedCall, "startedAt" | "durationMs">>(messages: readonly Pick<ChatMessage, "timestamp">[], calls: readonly Call[]): Map<number, Call[]> {
  const places = new Map<number, Call[]>();
  for (const call of calls) {
    const endedAt = call.startedAt + call.durationMs;
    let index = -1;
    messages.forEach((message, i) => { if (message.timestamp <= endedAt) index = i; });
    places.set(index, [...(places.get(index) ?? []), call]);
  }
  return places;
}

/** One question to the box about the call being placed: `ms` at most, and none once the owner has hung up. */
async function askWithin(sessionKey: string, signal: AbortSignal, ms: number): Promise<CallReadiness | null> {
  const stop = new AbortController();
  const timer = setTimeout(() => stop.abort(), ms);
  const hungUp = () => stop.abort();
  signal.addEventListener("abort", hungUp, { once: true });
  try {
    return await askCallReadiness(sessionKey, { signal: stop.signal });
  } finally {
    clearTimeout(timer);
    signal.removeEventListener("abort", hungUp);
  }
}

/**
 * What the box says at the press (`now`), and what the call goes by (`known`:
 * that, or else what the button was told). Asked again while Automatic is about
 * to place a simple call for a reason that may pass, or about to refuse the
 * call: a box without a simple engine has nothing else to offer. Null when
 * nothing is known, or once the owner has hung up.
 */
async function askForCall(
  sessionKey: string,
  { onButton, held, signal }: { onButton: CallEngineId; held: CallReadiness | null; signal: AbortSignal },
): Promise<{ now: CallReadiness | null; known: CallReadiness } | null> {
  const until = Date.now() + CALL_LIVE_AGAIN_MS;
  let now: CallReadiness | null = null;
  for (;;) {
    now = (await askWithin(sessionKey, signal, Math.min(ENGINE_NOW_MS, until - Date.now()))) ?? now;
    const known = now ?? held;
    if (!known) return null;
    const next = known.engine ?? (known.reason ? null : onButton);
    // At their chat limit no engine is theirs to wait for.
    const again = !now?.limit && (next === null || next === "simple") && liveMayReturn(known.liveMissing);
    if (!again || Date.now() + CALL_LIVE_AGAIN_EVERY_MS >= until) return { now, known };
    await new Promise((resolve) => { setTimeout(resolve, CALL_LIVE_AGAIN_EVERY_MS); });
    if (signal.aborted) return null;
  }
}

export function useChatCall(options: ChatCallOptions): ChatCall {
  const tr = useTr();
  const minutesLeft = useMinutesLeft();
  const optionsRef = useRef(options);
  useLayoutEffect(() => { optionsRef.current = options; });
  const { mayCall, isOwner, ready, activeKey, messages, answersRequests = false, open = true } = options;

  const canCall = useSyncExternalStore(noSubscription, readCanCall, () => false);
  const phone = useSyncExternalStore(subscribePhone, readPhone, () => false);
  const readiness = useCallReadiness({ enabled: mayCall && ready && canCall, sessionKey: activeKey });
  const readinessRef = useRef(readiness);
  useLayoutEffect(() => { readinessRef.current = readiness; });
  /** With the name the call was placed to: another tab may belong to another assistant. */
  const [ended, setEnded] = useState<((EndedCall & { name: string }) | SilenceLine)[]>([]);
  const [called, setCalled] = useState("ClawBox");
  const calledRef = useRef(called);
  const calledIn = useRef(new Set<string>());

  const host = useMemo<CallHost>(() => ({
    sessionKey: () => optionsRef.current.sessionKey(),
    isMain: (sessionKey) => optionsRef.current.isMain?.(sessionKey) ?? false,
    socket: () => optionsRef.current.socket(),
    request: (method, params) => optionsRef.current.request(method, params),
    sendTurn: async ({ text, idempotencyKey, sessionKey, clears, rangAbout, sharesScreen }) => {
      // The header's picks are the conversation's on screen: once the owner has
      // moved on, the call's own goes by what its session already holds.
      const onScreen = optionsRef.current.sessionKey() === sessionKey;
      const picks = onScreen ? optionsRef.current.turnOptions?.() : undefined;
      if (onScreen) optionsRef.current.scrollToBottom();
      const result = await optionsRef.current.adapter.sendTurn({ text, attachments: [], idempotencyKey, sessionKey, ownRun: true, callerSpeaks: true, rangAbout, sharesScreen, clears, ...picks });
      return result.acknowledgedOnly ? { acknowledged: true } : { acknowledged: false, text: result.text };
    },
    engineNow: async (sessionKey, { engine: onButton, signal }) => {
      // While the box does not say, what the button was told on Automatic stands.
      const held = readinessRef.current?.preference === "auto" ? readinessRef.current : null;
      const told = await askForCall(sessionKey, { onButton, held, signal });
      if (!told) return null;
      const { now, known } = told;
      if (now?.limit) return { refused: "chat_limit", detail: now.limit };
      if (now && !now.engine && now.reason) return { refused: now.reason, detail: now.clawboxAi?.resetsAt ?? undefined };
      // Still asking its gateway: an engine chosen by name is the one to try.
      const engine = now?.engine ?? (known.preference === "auto" ? undefined : known.preference);
      return {
        engine, voice: known.voice, silenceMinutes: known.silenceMinutes, callerName: known.callerName, clears: now?.clears, missing: now ? now.liveMissing : known.liveMissing && "no_answer",
        ...(engine === "clawbox-ai-live" && now?.clawboxAi ? { left: now.clawboxAi.nextCallSeconds } : {}),
        ...(known.preference === "auto" ? { automatic: { simple: known.available.simple } } : {}),
      };
    },
    simpleInstead: (why, detail) => {
      void fetch("/setup-api/call/readiness", {
        method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ why, detail }),
      }).catch(() => { /* only a line in the log */ });
    },
    // `chat.history` and not `sessions.describe`: a user's page may ask it of their own conversation.
    conversationNow: async (sessionKey) => {
      const { socket, request } = optionsRef.current;
      if (!socket()) return undefined;
      const history = (await request("chat.history", { sessionKey, limit: 1 })) as { sessionId?: string; sessionInfo?: { lifecycleRevision?: string } } | null;
      return history ? `${history.sessionId ?? ""} ${history.sessionInfo?.lifecycleRevision ?? ""}` : null;
    },
    holdLine: holdCallLine,
    spokenHere: saySpokenHere,
    // Only the conversation on screen is read again; another one is read when it is opened.
    onTurnSettled: (key) => { if (optionsRef.current.sessionKey() === key) optionsRef.current.reload(); },
    onSilence: (sessionKey, silentMinutes) => setEnded((prev) => [...prev, { sessionKey, startedAt: Date.now(), durationMs: 0, silentMinutes }]),
    onEnded: (call) => {
      setEnded((prev) => [...prev, { ...call, name: calledRef.current }]);
      if (optionsRef.current.sessionKey() === call.sessionKey) optionsRef.current.scrollToBottom();
    },
    // Its minutes are fewer now, on every button and in Settings.
    onClosed: (engine) => { if (engine === "clawbox-ai-live") window.dispatchEvent(new Event(CALL_SETTINGS_CHANGED_EVENT)); },
  }), []);

  const call = useCall({
    allowed: mayCall,
    // The last answer is kept while the chat reconnects, but no call starts from it: the wake phrase can ask then.
    engine: ready ? readiness?.engine ?? null : null,
    // No answer yet: the box or its gateway cannot be reached.
    reason: ready && readiness ? readiness.reason : "network",
    reasonDetail: readiness?.clawboxAi?.resetsAt,
    voice: readiness?.voice ?? DEFAULT_CALL_VOICE,
    greeting: (resumed, callerName) => callGreeting(tr, resumed, callerName),
    goodbye: tr("call.goodbye", "Goodbye!"),
    pausedWord: tr("call.status.paused", "Paused"),
    requestFailed: tr("call.requestFailed", "The assistant could not take this request."),
    silenceMinutes: readiness?.silenceMinutes,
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
  const place = useCallback((about?: string) => {
    calledIn.current.add(optionsRef.current.sessionKey());
    calledRef.current = name;
    setCalled(name);
    start(about);
  }, [name, start]);
  // A press on the Call button hands its event over: nothing of it is a call's.
  const startCall = useCallback(() => place(), [place]);

  /** The owner pressed Answer: the call is placed as soon as this chat is open and can place one. */
  const [answered, setAnswered] = useState<{ id: string; about: string; name: string; failed: boolean } | null>(null);
  /** The ring whose call was just placed, until it is up or has failed. */
  const openingRing = useRef<string | null>(null);
  const incomingName = useRef("ClawBox");
  const incoming = useIncomingCall({
    enabled: isOwner && options.openToAnswer !== undefined,
    onAnswered: ({ id, about }) => {
      setAnswered({ id, about, name: incomingName.current, failed: false });
      optionsRef.current.openToAnswer?.();
    },
    onOver: () => { setTimeout(() => { if (optionsRef.current.ready) optionsRef.current.reload(); }, RING_IN_CHAT_MS); },
  });
  useEffect(() => { if (incoming.ring) incomingName.current = incoming.ring.name ?? "ClawBox"; }, [incoming.ring]);
  const isStale = Boolean(incoming.ring && answered?.failed);
  // What is left on the screen of an earlier call must not hide the buttons of this one.
  // eslint-disable-next-line react-hooks/set-state-in-effect
  useEffect(() => { if (isStale) setAnswered(null); }, [isStale]);
  const canPlace = mayCall && ready && canCall && Boolean(readiness?.engine) && call.state.phase === "idle";
  useEffect(() => {
    if (!answered || answered.failed) return;
    if (canPlace) {
      // eslint-disable-next-line react-hooks/set-state-in-effect
      setAnswered(null);
      openingRing.current = answered.id;
      place(answered.about);
      return;
    }
    const timer = setTimeout(() => {
      ringNotOpened(answered.id);
      setAnswered({ ...answered, failed: true });
    }, RING_OPEN_MS);
    return () => clearTimeout(timer);
  }, [answered, canPlace, place]);
  const { phase } = call.state;
  useEffect(() => {
    if (!openingRing.current || phase === "idle" || phase === "connecting") return;
    if (!isCallLive(phase)) ringNotOpened(openingRing.current);
    openingRing.current = null;
  }, [phase]);
  const unplaced = useRef<string | null>(null);
  useEffect(() => { unplaced.current = answered && !answered.failed ? answered.id : null; }, [answered]);
  // The page goes between Answer and the call: there will be none.
  useEffect(() => {
    const gone = () => {
      const id = unplaced.current ?? openingRing.current;
      unplaced.current = null;
      openingRing.current = null;
      if (!id) return;
      ringNotOpened(id);
      setAnswered(null);
    };
    window.addEventListener("pagehide", gone);
    return () => { window.removeEventListener("pagehide", gone); gone(); };
  }, []);

  // The wake phrase is a press on Call, made once this chat is there to take it.
  const [requestedAt, setRequestedAt] = useState<number | null>(null);
  /** Taken back at once: the timer of a request may fire before React has cleared it. */
  const waits = useRef(false);
  useEffect(() => {
    if (!answersRequests) return;
    const onRequest = () => {
      // Said during a pause it is the press on Continue, whichever chat the call is in.
      if (resumePausedCall()) return;
      waits.current = true;
      setRequestedAt((at) => at ?? Date.now());
    };
    window.addEventListener(CALL_REQUEST_EVENT, onRequest);
    return () => window.removeEventListener(CALL_REQUEST_EVENT, onRequest);
  }, [answersRequests]);
  const dropRequest = useCallback(() => { waits.current = false; setRequestedAt(null); }, []);
  // Closing the chat takes back what was still waiting for it, and so does switching the wake phrase off.
  useEffect(() => (open ? dropRequest : undefined), [open, dropRequest]);
  const { on: wakes } = useWakePage();
  useEffect(() => (wakes ? dropRequest : undefined), [wakes, dropRequest]);
  const decided = ready && Boolean(readiness && (readiness.engine || !readiness.pending));
  /** As the call itself would find it now: a timer may still know the answer from before. */
  const decidedRef = useRef(decided);
  useLayoutEffect(() => { decidedRef.current = decided; });
  useEffect(() => {
    if (requestedAt === null) return;
    const until = requestedAt + CALL_REQUEST_MS;
    const timer = setTimeout(() => {
      if (!waits.current) return;
      dropRequest();
      // A computer that slept in between wakes up with the request long over: no microphone then.
      if (!decidedRef.current || Date.now() <= until) startCall();
    }, decided ? 0 : Math.max(0, until - Date.now()));
    return () => clearTimeout(timer);
  }, [requestedAt, decided, startCall, dropRequest]);

  const { words } = call;
  const endIn = useCallback((key: string, keepCards = false) => {
    hangUpIn(key);
    // Closed or started anew: a wake phrase that still waits was not said to what comes next.
    if (optionsRef.current.sessionKey() === key) dropRequest();
    if (!keepCards) {
      setEnded((prev) => prev.filter((one) => one.sessionKey !== key));
      words.drop((row) => row.sessionKey === key);
    }
    return calledIn.current.has(key);
  }, [hangUpIn, dropRequest, words]);
  const places = useMemo(
    () => placeEndedCalls(messages, ended.filter((one) => one.sessionKey === activeKey)),
    [messages, ended, activeKey],
  );
  const said = useSyncExternalStore(words.subscribe, words.list, words.list);
  const wordPlaces = useMemo(() => {
    const at = new Map<number, number[]>();
    for (const row of said) {
      if (row.sessionKey !== activeKey || isInChat(row, messages)) continue;
      // At the end while it is said, and on its way into the history; one that stays the page's own keeps its place.
      const { endedAt } = row;
      const index = endedAt === null || (row.filedAt !== undefined && isCallLive(phase)) ? messages.length - 1 : messages.findLastIndex((message) => message.timestamp <= endedAt);
      at.set(index, [...(at.get(index) ?? []), row.id]);
    }
    return at;
  }, [said, activeKey, messages, phase]);
  // For good: the message may leave the page of the history that is read, and the row must not come back then.
  useEffect(() => { words.drop((row) => row.sessionKey === activeKey && isInChat(row, messages)); }, [words, activeKey, messages, said]);
  const label = tr("call.start", "Call {name}", { name });
  const left = readiness?.engine === "clawbox-ai-live" ? readiness.clawboxAi?.nextCallSeconds : undefined;

  return {
    available: mayCall && ready && canCall && Boolean(readiness?.engine),
    busy: call.state.phase !== "idle",
    label,
    title: left === undefined ? label : `${label} · ${minutesLeft(left)}`,
    start: startCall,
    hangUpIn: endIn,
    dropRequest,
    view: (
      <>
        {phone ? <CallScreen call={call} name={called} /> : <CallCard call={call} name={called} />}
        {(answered || incoming.ring) && (
          <IncomingCall
            stage={!answered ? "ringing" : answered.failed ? "failed" : "opening"}
            name={answered?.name ?? incoming.ring?.name ?? "ClawBox"}
            about={answered?.about ?? incoming.ring?.about ?? ""}
            phone={phone}
            canAnswer={canCall}
            busy={incoming.busy}
            onReply={incoming.reply}
            onClose={() => {
              if (answered && !answered.failed) ringNotOpened(answered.id);
              setAnswered(null);
            }}
          />
        )}
      </>
    ),
    cardsAfter: (index) => (
      <>
        {index === -1 && phone && phase !== "idle" && call.state.minimised && <div aria-hidden="true" data-testid="call-bar-space" style={{ height: CALL_BAR_SPACE + (call.sharing ? CALL_BAR_SHARING_SPACE : 0) }} />}
        {[
          ...(places.get(index) ?? []).map((one) => ({
            at: one.startedAt + one.durationMs,
            shown: "silentMinutes" in one
              ? <p key={one.startedAt} data-testid="call-silence-line" style={{ marginBlock: 0, textAlign: "center", fontSize: 12.5, color: "var(--chat-ink-3)" }}>{tr("call.silencePaused", "Paused after {minutes} minutes of silence", { minutes: one.silentMinutes })}</p>
              : <CallEndedCard key={one.startedAt} call={one} name={one.name} loadTranscript={loadTranscript} />,
          })),
          // What was said before such a pause stands above its line.
          ...(wordPlaces.get(index) ?? []).map((id) => ({ at: words.row(id)?.startedAt ?? 0, shown: <CallWords key={id} words={words} id={id} /> })),
        ].sort((a, b) => a.at - b.at).map((one) => one.shown)}
      </>
    ),
    hasWords: wordPlaces.size > 0,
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
      title={call.title}
      data-testid="chat-call"
      className="chat-tool chat-call"
      style={large ? { width: 44, height: 44, borderRadius: 12 } : undefined}
    >
      <PhoneIcon size={large ? 21 : 18} />
    </button>
  );
}
