"use client";

import { useCallback, useEffect, useRef, useState, useSyncExternalStore, type RefObject } from "react";
import type { ChatMessage } from "@/lib/chat-history-cache";

/**
 * Suggested replies (TASK-3847): up to three things the owner may well say
 * next, offered as bubbles under the newest finished answer.
 *
 * This is the chat's half only: it takes what a source hands it and guesses
 * nothing itself. With no source the chat is exactly what it was.
 */
export interface ReplySuggestion {
  /** What the bubble shows, short. */
  label: string;
  /** The whole message, in the owner's voice and the conversation's language. */
  send: string;
}

/** What a source tells the chat: the replies for the newest finished answer of `sessionKey`. An empty list takes them back. */
export interface ReplySuggestionEvent {
  sessionKey: string;
  suggestions: unknown;
}

/** Where they come from: handed over, asked for, or both. MUST keep one identity for the chat's life, like the harness wiring. */
export interface ReplySuggestionSource {
  subscribe?: (listener: (event: ReplySuggestionEvent) => void) => () => void;
  /** Asked once per finished answer, by its name. `signal` aborts as soon as nobody wants them any more. */
  ask?: (sessionKey: string, answerId: string, signal: AbortSignal) => Promise<unknown>;
}

/** A turn of `sessionKey` that has just ended in an answer. A new object for each one. */
export interface FinishedTurn {
  sessionKey: string;
  /** The box's own name for that answer: OpenClaw's run id, Hermes' `answeredAt`. Empty when it gave none, and then nothing is asked. */
  answerId: string;
}

export const MAX_REPLY_SUGGESTIONS = 3;
export const MAX_REPLY_LABEL_CHARS = 80;
export const MAX_REPLY_SEND_CHARS = 1000;

/**
 * The list as it may be shown. A reply is words for the assistant and never a
 * command: a message that starts with "/" would be run by the harness itself
 * (`/approve`, `/reset`), so such an entry is dropped, as is one that is not
 * text, is empty, is too long to have been read, or says what another says.
 */
export function readReplySuggestions(value: unknown): ReplySuggestion[] {
  if (!Array.isArray(value)) return [];
  const kept: ReplySuggestion[] = [];
  for (const entry of value as unknown[]) {
    const { label: rawLabel, send: rawSend } = (entry ?? {}) as Partial<Record<"label" | "send", unknown>>;
    if (typeof rawLabel !== "string" || typeof rawSend !== "string") continue;
    const label = rawLabel.replace(/\s+/g, " ").trim();
    const send = rawSend.trim();
    if (!label || label.length > MAX_REPLY_LABEL_CHARS || !send || send.length > MAX_REPLY_SEND_CHARS || send.startsWith("/")) continue;
    if (kept.some((other) => other.send === send || other.label === label)) continue;
    kept.push({ label, send });
    if (kept.length === MAX_REPLY_SUGGESTIONS) break;
  }
  return kept;
}

type Line = Pick<ChatMessage, "role" | "text"> & { variant?: string; failedRun?: string; images?: string[]; audio?: string[]; files?: string[] };

/**
 * Which answer is the newest finished one, as a value that survives a history
 * read replacing the message objects: the owner's last words and the answer to
 * them. Null when the conversation does not end in an answer. A line that only
 * states a fact (the model was switched, another one answered) is looked past;
 * a stop and a failure are not.
 */
export function newestAnswer(messages: readonly Line[]): string | null {
  let end = messages.length - 1;
  while (end >= 0 && messages[end].role === "system" && !messages[end].failedRun && (messages[end].variant === "success" || messages[end].variant === "notice")) end -= 1;
  const answer = messages[end];
  if (answer?.role !== "assistant") return null;
  if (!answer.text.trim() && !answer.images?.length && !answer.audio?.length && !answer.files?.length) return null;
  let asked = end - 1;
  while (asked >= 0 && messages[asked].role !== "user") asked -= 1;
  return `${messages[asked]?.text ?? ""}\u0000${answer.text}`;
}

/**
 * Does the message say more than its label? Then the owner is shown all of it
 * before it is theirs. Case, spaces and how it ends say nothing; any other sign
 * may turn the meaning round ("+10", "-10").
 */
export function saysMoreThanLabel({ label, send }: ReplySuggestion): boolean {
  const words = (text: string) => text.toLowerCase().replace(/\s+/g, "").replace(/[\p{Terminal_Punctuation}…]+$/u, "") || text;
  return words(label) !== words(send);
}

const pageVisible = () => document.visibilityState === "visible";
function onPageVisibility(changed: () => void): () => void {
  document.addEventListener("visibilitychange", changed);
  return () => document.removeEventListener("visibilitychange", changed);
}

interface Offer { answer: string; suggestions: ReplySuggestion[] }
const NONE: ReplySuggestion[] = [];

/**
 * The replies to show in one chat, now.
 *
 * They belong to the answer that was newest when they arrived. Anything after
 * it, sent here or on another device, ends them for good; `aside` only hides
 * them (a decision waits, the composer has words) and they come back after it.
 */
export function useReplySuggestions({ source, chat, sessionKey, messages, finished, open = true, busy, aside }: {
  source: ReplySuggestionSource | undefined;
  /** The conversation on screen, as rendered: each keeps its own replies through a tab switch. */
  chat: string;
  /** The same conversation's session key, as the source names it. */
  sessionKey: RefObject<string>;
  messages: readonly Line[];
  /** The turn that ended last, when it ended in an answer: what a source is asked about. */
  finished: FinishedTurn | null;
  /** The chat is open. Closing it takes back what was asked. */
  open?: boolean;
  /** A turn runs, or waits its go: replies that arrive now are for an answer already behind. */
  busy: boolean;
  aside: boolean;
}): {
  suggestions: ReplySuggestion[];
  /** Take them off the screen for a press. False when an earlier press already did: a double press sends once. */
  take: () => boolean;
} {
  const [offers, setOffers] = useState<ReadonlyMap<string, Offer>>(() => new Map());
  const answer = source ? newestAnswer(messages) : null;
  const offer = offers.get(chat);
  const stale = offer !== undefined && messages.length > 0 && offer.answer !== answer;
  if (stale) setOffers(without(offers, chat));

  const now = useRef({ chat, answer, busy });
  useEffect(() => { now.current = { chat, answer, busy }; }, [chat, answer, busy]);
  useEffect(() => source?.subscribe?.((event) => {
    const { chat: shown, answer: newest, busy: working } = now.current;
    if (event.sessionKey !== sessionKey.current || newest === null || working) return;
    const suggestions = readReplySuggestions(event.suggestions);
    setOffers((prev) => (suggestions.length ? new Map(prev).set(shown, { answer: newest, suggestions }) : without(prev, shown)));
  }), [source, sessionKey]);

  // What is being asked for. Anything that ends the answer it is about, or
  // takes that answer off the screen, ends the request too.
  const request = useRef<{ chat: string; answer: string; cancel: AbortController } | null>(null);
  useEffect(() => {
    const asked = request.current;
    if (!asked || (source && open && !busy && asked.chat === chat && asked.answer === answer)) return;
    asked.cancel.abort();
    request.current = null;
  }, [source, open, busy, chat, answer]);
  useEffect(() => () => request.current?.cancel.abort(), []);

  const visible = useSyncExternalStore(onPageVisibility, pageVisible, () => false);
  const answered = useRef<{ turn: FinishedTurn | null; answer: string | null }>({ turn: null, answer: null });
  // The answer to a command is the harness's own output, not a conversation.
  const command = !!source?.ask && messages.findLast((m) => m.role === "user")?.text.startsWith("/");
  useEffect(() => {
    // A new turn: the same words again are a new answer.
    if (busy) answered.current.answer = null;
    // Not seen yet, or the next message is already on its way: later, or never.
    if (!source?.ask || !finished || finished === answered.current.turn || busy || !open || !visible) return;
    answered.current.turn = finished;
    // One answer can end twice: its spoken half is a message of its own.
    if (answer === null || !finished.answerId || answer === answered.current.answer || command || finished.sessionKey !== sessionKey.current) return;
    answered.current.answer = answer;
    const cancel = new AbortController();
    request.current = { chat, answer, cancel };
    source.ask(finished.sessionKey, finished.answerId, cancel.signal).then((value) => {
      const suggestions = readReplySuggestions(value);
      if (!cancel.signal.aborted && suggestions.length > 0) setOffers((prev) => new Map(prev).set(chat, { answer, suggestions }));
    }).catch(() => { /* none, then: a chat without suggestions is an ordinary chat */ });
  }, [source, finished, chat, sessionKey, answer, command, busy, open, visible]);

  const shown = offer && !stale && !busy && !aside && offer.answer === answer ? offer.suggestions : NONE;
  const taken = useRef<ReplySuggestion[] | null>(null);
  const take = useCallback(() => {
    if (shown.length === 0 || taken.current === shown) return false;
    taken.current = shown;
    setOffers((prev) => without(prev, chat));
    return true;
  }, [shown, chat]);
  return { suggestions: shown, take };
}

function without(offers: ReadonlyMap<string, Offer>, chat: string): ReadonlyMap<string, Offer> {
  if (!offers.has(chat)) return offers;
  const next = new Map(offers);
  next.delete(chat);
  return next;
}
