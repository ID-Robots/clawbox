"use client";

// Everything that waits on the person, for the bell in the chat header
// (TASK-3972): the agent's questions, the operator approvals and Hermes'
// clarifies, from every one of this person's chats rather than only the one on
// screen. Nothing here is a queue of its own: a request is put in and taken out
// by the same frames that draw and settle its card.

import { useCallback, useEffect, useMemo, useRef, useState, useSyncExternalStore } from "react";
import { upsertClarifyCard, type ClarifyCardState } from "@/lib/chat-clarify";
import { plainTextForLabel } from "@/lib/chat-markdown";
import { retryWhileAgentStarting } from "@/lib/chat-gateway-starting";
import { chatKeyUser } from "@/lib/chat-scope";
import { isChatTabKey } from "@/lib/chat-tabs";
import { boxNowMs } from "@/lib/box-clock";
import { readApprovalReplay, sessionApprovalSubscribeParams, type ApprovalCard, type ApprovalReplay } from "@/lib/gateway-approvals";
import type { QuestionCard, QuestionResolution } from "@/lib/gateway-questions";

export interface ChatRequest {
  readonly id: string;
  readonly kind: "question" | "approval" | "clarify";
  /** The sessions the frame named, best first. Whose they are is decided when the list is drawn. */
  readonly sessionKeys: readonly string[];
  /** What is asked, raw; `requestText` makes the line that is shown. */
  readonly text: string;
  readonly createdAtMs: number;
  /** Infinity when the harness does not say. */
  readonly expiresAtMs: number;
  /** It arrived as it was raised, not in a replay: only then may it make a sound. */
  readonly live: boolean;
}

/** A request tied to one of this person's chats. */
export interface OwnRequest extends ChatRequest {
  readonly chatKey: string;
}

/** A request whose whole window is this or less is time-sensitive. */
export const TIME_SENSITIVE_MS = 5 * 60_000;

export function isTimeSensitive(request: ChatRequest): boolean {
  return request.createdAtMs > 0 && request.expiresAtMs - request.createdAtMs <= TIME_SENSITIVE_MS;
}

const DIRECTIVE_LINE = /^(?:MEDIA|TILES):/i;

/** The line a row shows: the first one, and never a raw `MEDIA:` or `TILES:` one. */
export function requestText(raw: string): { picture: boolean; text: string } {
  const lines = raw.split(/\r?\n/).map((line) => line.trim()).filter(Boolean);
  const picture = DIRECTIVE_LINE.test(lines[0] ?? "");
  const line = lines.find((candidate) => !DIRECTIVE_LINE.test(candidate)) ?? "";
  return { picture, text: plainTextForLabel(line, 160) };
}

/** "4:05", or "1:02:07" from an hour up. */
export function formatTimeLeft(ms: number): string {
  const total = Math.max(0, Math.ceil(ms / 1000));
  const seconds = String(total % 60).padStart(2, "0");
  const minutes = Math.floor(total / 60) % 60;
  const hours = Math.floor(total / 3600);
  return hours > 0 ? `${hours}:${String(minutes).padStart(2, "0")}:${seconds}` : `${minutes}:${seconds}`;
}

/**
 * Which of this person's chats a request belongs to, or null.
 *
 * The owner's socket carries everybody's questions, so a request counts only
 * when it names a chat on this person's own strip (`ownKeys`: their main and
 * their tabs, as the chat list holds them). A request that names no session, or
 * one that is not on the strip, is left out. The gateway spells a bare key in
 * its canonical `agent:main:` form, which is the one difference allowed.
 */
export function ownChatOf(request: Pick<ChatRequest, "sessionKeys">, ownKeys: readonly string[]): string | null {
  for (const raw of request.sessionKeys) {
    const key = raw.trim().toLowerCase();
    if (!key) continue;
    for (const own of ownKeys) {
      const mine = own.trim().toLowerCase();
      if (!mine || chatKeyUser(key) !== chatKeyUser(mine)) continue;
      if (key === mine || (!mine.includes(":") && key === `agent:main:${mine}`)) return own;
    }
  }
  return null;
}

function requestOfQuestion(card: QuestionCard, live: boolean): ChatRequest {
  return {
    id: card.id,
    kind: "question",
    sessionKeys: [card.sessionKey],
    text: card.questions[0]?.question ?? "",
    createdAtMs: card.createdAtMs,
    expiresAtMs: card.expiresAtMs,
    live,
  };
}

function requestOfApproval(card: ApprovalCard, sessionKeys: readonly string[], live: boolean): ChatRequest {
  return {
    id: card.id,
    kind: "approval",
    sessionKeys,
    text: card.headline || card.detail,
    createdAtMs: card.createdAtMs,
    expiresAtMs: card.expiresAtMs,
    live,
  };
}

/** `next` in place of the request with its id. A replay never makes a known request live, nor the other way round. */
function put(list: readonly ChatRequest[], next: ChatRequest): ChatRequest[] {
  const at = list.findIndex((request) => request.id === next.id);
  if (at < 0) return [...list, next];
  return list.map((request, i) => (i === at ? { ...next, live: request.live } : request));
}

function without(list: ChatRequest[], id: string): ChatRequest[] {
  return list.some((request) => request.id === id) ? list.filter((request) => request.id !== id) : list;
}

// ── Hermes' clarifies ───────────────────────────────────────────────────────
//
// A clarify lives in the turn that asked it, and a turn goes on when its tab is
// left. Held here, for the page, so the bell still lists it and the card is
// there again when the person comes back to that tab.

interface HeldClarify {
  readonly card: ClarifyCardState;
  readonly sessionKey: string;
  readonly runId: string;
  readonly at: number;
}

const NO_CLARIFIES: readonly HeldClarify[] = [];
let heldClarifies: readonly HeldClarify[] = NO_CLARIFIES;
const clarifyListeners = new Set<() => void>();

function setHeldClarifies(next: readonly HeldClarify[]): void {
  if (next.length === heldClarifies.length && next.every((held, i) => held === heldClarifies[i])) return;
  heldClarifies = next.length ? next : NO_CLARIFIES;
  for (const listener of [...clarifyListeners]) listener();
}

function subscribeClarifies(listener: () => void): () => void {
  clarifyListeners.add(listener);
  return () => { clarifyListeners.delete(listener); };
}

const allAnswered = (card: ClarifyCardState) => card.questions.every((question) => Object.hasOwn(card.answered, question.qid));

/** A clarify frame of the turn `runId` in `sessionKey`. */
export function holdClarify(sessionKey: string, runId: string, frame: Parameters<typeof upsertClarifyCard>[1]): void {
  const kept = heldClarifies.find((held) => held.card.requestId === frame.requestId);
  const [card] = upsertClarifyCard(kept ? [kept.card] : [], frame);
  const next: HeldClarify = { card, sessionKey, runId, at: kept?.at ?? Date.now() };
  const rest = heldClarifies.filter((held) => held !== kept);
  setHeldClarifies(allAnswered(card) ? rest : [...rest, next]);
}

/** An answer the harness took: the request is over once every question has one. */
export function answerHeldClarify(requestId: string, qid: string, answer: string): void {
  const kept = heldClarifies.find((held) => held.card.requestId === requestId);
  if (kept) holdClarify(kept.sessionKey, kept.runId, { requestId, questions: kept.card.questions, answered: { [qid]: answer } });
}

/** The agent stopped waiting for `requestId`, or the turn `runId` that asked is over. */
export function dropHeldClarifies(gone: { requestId?: string; runId?: string }): void {
  setHeldClarifies(heldClarifies.filter((held) => held.card.requestId !== gone.requestId && held.runId !== gone.runId));
}

/** The cards of a chat that is shown again while its turn still runs. */
export function heldClarifiesOf(sessionKey: string): ClarifyCardState[] {
  return heldClarifies.filter((held) => held.sessionKey === sessionKey).map((held) => held.card);
}

// ── The approvals of every chat ─────────────────────────────────────────────

/** This bell's own observer, so the chat's subscribe to its open tab and this one never undo each other. */
const APPROVALS_SUBSCRIPTION = "clawbox-request-bell";

/**
 * Hear about the approvals of each of `sessionKeys` while `connected`: the
 * gateway sends `session.approval` only for a session the socket subscribed to
 * with `includeApprovals`, and answers with what is pending there. One at a
 * time, on a box that is still busy connecting: one that is starting is asked
 * again (as `subscribeSessionApprovals` does), and one that refuses says nothing
 * about what is pending there: the bell keeps what it knows of that chat, and
 * asks again when the chats change or the socket is new.
 */
export function useChatApprovals({ connected, sessionKeys, request, replayed }: {
  connected: boolean;
  sessionKeys: readonly string[];
  request: (method: string, params: unknown) => Promise<unknown>;
  replayed: (replay: ApprovalReplay, sessionKey: string) => void;
}): void {
  // Per socket: a new connection starts with none, and ends the last one's waits.
  // Each chat with the attempt that holds it: one that was left and came back has
  // a new attempt, and the old one's late answer must not speak for it.
  const subscribed = useRef(new Map<string, symbol>());
  const socket = useRef<AbortController | null>(null);
  useEffect(() => {
    if (!connected) return;
    const controller = new AbortController();
    const held = subscribed.current;
    socket.current = controller;
    return () => {
      controller.abort();
      held.clear();
    };
  }, [connected]);
  useEffect(() => {
    const held = subscribed.current;
    const signal = socket.current?.signal;
    if (!connected || !signal) return;
    for (const key of [...held.keys()]) {
      if (sessionKeys.includes(key)) continue;
      held.delete(key);
      void request("sessions.messages.unsubscribe", { key, subscriptionId: APPROVALS_SUBSCRIPTION }).catch(() => {});
    }
    let over = false;
    void (async () => {
      for (const key of sessionKeys) {
        if (over) return;
        if (held.has(key)) continue;
        const attempt = Symbol(key);
        held.set(key, attempt);
        try {
          const answer = await retryWhileAgentStarting(
            () => request("sessions.messages.subscribe", { ...sessionApprovalSubscribeParams(key), subscriptionId: APPROVALS_SUBSCRIPTION }),
            { signal },
          );
          if (signal.aborted) return;
          if (held.get(key) === attempt) replayed(readApprovalReplay((answer as { approvalReplay?: unknown } | null)?.approvalReplay), key);
          // Its tab was closed, or came on screen, while this one waited.
          else if (!held.has(key)) void request("sessions.messages.unsubscribe", { key, subscriptionId: APPROVALS_SUBSCRIPTION }).catch(() => {});
        } catch {
          if (signal.aborted) return;
          if (held.get(key) === attempt) held.delete(key);
        }
      }
    })();
    return () => { over = true; };
  }, [connected, sessionKeys, request, replayed]);
}

// ── From the full-page chat to the popup ────────────────────────────────────

const HANDOFF_KEY = "clawbox-chat-open-request";

/** Leave a request for the chat of the page this one is about to go to. */
export function leaveChatHandoff(request: Pick<OwnRequest, "id" | "kind" | "chatKey">): void {
  try {
    window.sessionStorage.setItem(HANDOFF_KEY, JSON.stringify({ id: request.id, kind: request.kind, chatKey: request.chatKey }));
  } catch {
    // The chat still opens, where the person left it.
  }
}

/** The request left for this page, once. */
export function takeChatHandoff(): Pick<OwnRequest, "id" | "kind" | "chatKey"> | null {
  try {
    const left = window.sessionStorage.getItem(HANDOFF_KEY);
    if (left === null) return null;
    window.sessionStorage.removeItem(HANDOFF_KEY);
    const { id, kind, chatKey } = JSON.parse(left) as Record<string, unknown>;
    return typeof id === "string" && typeof chatKey === "string" && (kind === "question" || kind === "approval" || kind === "clarify")
      ? { id, kind, chatKey }
      : null;
  } catch {
    return null;
  }
}

// ── The sound ───────────────────────────────────────────────────────────────

const SOUND_KEY = "clawbox-chat-request-sound";
const RUNG_KEY_PREFIX = "clawbox-chat-request-rung:";
/** How long another browser tab gets to put its own name on the same request. */
const RUNG_SETTLE_MS = 150;
/** Well past the longest window that rings. */
const RUNG_KEEP_MS = 60 * 60_000;
const CHIME_SECONDS = 0.5;

const soundListeners = new Set<() => void>();
/** The choice of a browser that would not store it. */
let soundHeld: boolean | null = null;

export function readRequestSound(): boolean {
  if (soundHeld !== null) return soundHeld;
  try {
    return window.localStorage.getItem(SOUND_KEY) !== "off";
  } catch {
    return true;
  }
}

function writeRequestSound(on: boolean): void {
  try {
    window.localStorage.setItem(SOUND_KEY, on ? "on" : "off");
    soundHeld = null;
  } catch {
    soundHeld = on;
  }
  for (const listener of [...soundListeners]) listener();
}

function subscribeSound(listener: () => void): () => void {
  const onStorage = (event: StorageEvent) => { if (event.key === null || event.key === SOUND_KEY) listener(); };
  soundListeners.add(listener);
  window.addEventListener("storage", onStorage);
  return () => {
    soundListeners.delete(listener);
    window.removeEventListener("storage", onStorage);
  };
}

/** Whether an urgent request makes a sound in this browser. On until turned off. */
export function useRequestSound(): [boolean, (on: boolean) => void] {
  return [useSyncExternalStore(subscribeSound, readRequestSound, () => true), writeRequestSound];
}

const wait = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));

/**
 * Whether THIS browser tab is the one that rings for `id`. Every tab writes its
 * own name and the last one written stands; a tab that finds a name leaves the
 * request alone. (`navigator.locks` needs HTTPS, which a box on its LAN has not.)
 */
async function claimRing(id: string): Promise<boolean> {
  const key = RUNG_KEY_PREFIX + id;
  const name = `${Date.now()}:${Math.random()}`;
  try {
    const store = window.localStorage;
    if (store.getItem(key) !== null) return false;
    for (const old of Object.keys(store)) {
      if (old.startsWith(RUNG_KEY_PREFIX) && !(Date.now() - parseInt(store.getItem(old) ?? "", 10) < RUNG_KEEP_MS)) store.removeItem(old);
    }
    store.setItem(key, name);
    await wait(RUNG_SETTLE_MS);
    return store.getItem(key) === name;
  } catch {
    // Nowhere to ask the other tabs: no sound rather than one from each.
    return false;
  }
}

/** One soft two-note chime, drawn with Web Audio; settles when it has been heard out. */
function chime(audio: AudioContext): Promise<void> {
  const from = audio.currentTime;
  const tone = audio.createOscillator();
  const level = audio.createGain();
  tone.type = "sine";
  tone.frequency.setValueAtTime(660, from);
  tone.frequency.setValueAtTime(880, from + 0.14);
  level.gain.setValueAtTime(0.0001, from);
  level.gain.exponentialRampToValueAtTime(0.08, from + 0.03);
  level.gain.exponentialRampToValueAtTime(0.0001, from + CHIME_SECONDS);
  tone.connect(level);
  level.connect(audio.destination);
  const heard = new Promise<void>((resolve) => { tone.onended = () => resolve(); });
  tone.start(from);
  tone.stop(from + CHIME_SECONDS);
  return heard;
}

/** The requests this page has already dealt with, whichever of its chats saw them. */
const dealtWith = new Set<string>();

async function ringOnce(id: string): Promise<void> {
  let audio: AudioContext | null = null;
  try {
    audio = new AudioContext();
    // Blocked until the person has used the page: `resume` then waits for a
    // click, and a chime that late says nothing. Asked before the claim, so a
    // tab that may not play leaves the sound to one that may.
    if (audio.state !== "running") await Promise.race([audio.resume(), wait(300)]);
    if (audio.state !== "running" || !(await claimRing(id))) return;
    // The device may start late: closing on a clock of our own would cut the tone.
    await Promise.race([chime(audio), wait(5_000)]);
  } catch {
    // No sound here. The bell shows the request all the same.
  } finally {
    void audio?.close().catch(() => {});
  }
}

// ── The chat's side ─────────────────────────────────────────────────────────

const byUrgency = (a: ChatRequest, b: ChatRequest) =>
  Number(isTimeSensitive(b)) - Number(isTimeSensitive(a))
  || (a.expiresAtMs === b.expiresAtMs ? a.createdAtMs - b.createdAtMs : a.expiresAtMs - b.expiresAtMs);

/**
 * The open requests of this person's chats, and the calls a chat surface makes
 * as the frames about them arrive.
 */
export function useChatRequests({ mainKey, tabKeys, enabled = true, refreshTabs }: {
  /** The person's main conversation; empty until it is known. */
  mainKey: string;
  /** Their side conversations, as the chat list has them. */
  tabKeys: readonly string[];
  /** Off for a surface that draws no bell. */
  enabled?: boolean;
  /** Read the chat list again: a request came from a tab opened since. */
  refreshTabs?: () => void;
}) {
  const [held, setHeld] = useState<ChatRequest[]>([]);
  const clarifies = useSyncExternalStore(subscribeClarifies, () => heldClarifies, () => NO_CLARIFIES);
  const [now, setNow] = useState(() => boxNowMs());

  const waiting = useMemo(() => !enabled ? [] : [
    ...held,
    ...clarifies.map((clarify): ChatRequest => ({
      id: clarify.card.requestId,
      kind: "clarify",
      sessionKeys: [clarify.sessionKey],
      text: clarify.card.questions.find((question) => !Object.hasOwn(clarify.card.answered, question.qid))?.question ?? "",
      createdAtMs: clarify.at,
      expiresAtMs: Number.POSITIVE_INFINITY,
      live: true,
    })),
  ].filter((request) => request.expiresAtMs > now), [enabled, held, clarifies, now]);

  const requests = useMemo(() => {
    const ownKeys = mainKey ? [mainKey, ...tabKeys] : [];
    return waiting
      .flatMap((request): OwnRequest[] => {
        const chatKey = ownChatOf(request, ownKeys);
        return chatKey === null ? [] : [{ ...request, chatKey }];
      })
      .sort(byUrgency);
  }, [waiting, mainKey, tabKeys]);

  // One timeout at the earliest expiry, never a ticker, as the cards' own clocks.
  useEffect(() => {
    const soonest = Math.min(...waiting.map((request) => request.expiresAtMs));
    if (!Number.isFinite(soonest)) return;
    const timer = window.setTimeout(() => setNow(boxNowMs()), Math.min(Math.max(0, soonest - boxNowMs()), 2 ** 31 - 1));
    return () => window.clearTimeout(timer);
  }, [waiting]);

  // One sound for a request that arrives live and cannot wait. One that arrives
  // while the sound is off is dealt with too: turning it on rings for nothing old.
  useEffect(() => {
    for (const request of requests) {
      if (!request.live || !isTimeSensitive(request) || dealtWith.has(request.id)) continue;
      dealtWith.add(request.id);
      if (readRequestSound()) void ringOnce(request.id);
    }
  }, [requests]);

  // A tab of this person's own that this surface has not heard of: the list is
  // read again, a few times at most, and the request shows once the box lists it.
  const askedFor = useRef(new Map<string, number>());
  const [askAgain, setAskAgain] = useState(0);
  useEffect(() => {
    if (!mainKey) return;
    const unheard = new Set(waiting.flatMap((request) => request.sessionKeys).filter((key) =>
      isChatTabKey(key) && chatKeyUser(key) === chatKeyUser(mainKey) && !tabKeys.includes(key) && (askedFor.current.get(key) ?? 0) < 3));
    if (!unheard.size) return;
    for (const key of unheard) askedFor.current.set(key, (askedFor.current.get(key) ?? 0) + 1);
    refreshTabs?.();
    const timer = window.setTimeout(() => setAskAgain((times) => times + 1), 3_000);
    return () => window.clearTimeout(timer);
  }, [waiting, mainKey, tabKeys, refreshTabs, askAgain]);

  const drop = useCallback((id: string) => setHeld((prev) => without(prev, id)), []);

  return {
    requests,
    /** `question.requested`, whichever chat it is for. */
    questionAsked: useCallback((card: QuestionCard) => {
      setNow(boxNowMs());
      setHeld((prev) => card.status === "pending" ? put(prev, requestOfQuestion(card, true)) : without(prev, card.id));
    }, []),
    /** `question.resolved`, or the answer to this chat's own `question.resolve`. */
    questionEnded: useCallback((resolution: QuestionResolution | null) => { if (resolution) drop(resolution.id); }, [drop]),
    /** `question.list`: the whole pending set, so what it leaves out is over. */
    questionsReplayed: useCallback((pending: readonly QuestionCard[]) => {
      setNow(boxNowMs());
      setHeld((prev) => pending.reduce<ChatRequest[]>(
        (list, card) => put(list, requestOfQuestion(card, false)),
        prev.filter((request) => request.kind !== "question" || pending.some((card) => card.id === request.id)),
      ));
    }, []),
    /** `session.approval`, with the sessions its envelope names. */
    approvalChanged: useCallback((card: ApprovalCard, sessionKeys: readonly string[]) => {
      setNow(boxNowMs());
      setHeld((prev) => card.status === "pending" ? put(prev, requestOfApproval(card, sessionKeys, true)) : without(prev, card.id));
    }, []),
    /** The pending approvals of one chat, from its subscribe. */
    approvalsReplayed: useCallback((replay: ApprovalReplay, sessionKey: string) => {
      setNow(boxNowMs());
      const pending = replay.cards.filter((card) => card.status === "pending");
      setHeld((prev) => pending.reduce<ChatRequest[]>(
        (list, card) => put(list, requestOfApproval(card, [sessionKey], false)),
        replay.truncated ? prev : prev.filter((request) => request.kind !== "approval" || !request.sessionKeys.includes(sessionKey) || pending.some((card) => card.id === request.id)),
      ));
    }, []),
    drop,
  };
}
