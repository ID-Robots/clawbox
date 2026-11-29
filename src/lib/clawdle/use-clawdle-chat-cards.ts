"use client";

// useClawdleChatCards(active) — the canvases the agent presented IN THE CHAT
// (TASK-2881), for the chat's card host (src/components/CodingChatCards.tsx).
//
//   const { shown, nudge, dismiss } = useClawdleChatCards(active);
//
// Driven like the coding cards: GET /setup-api/clawdle once the chat is
// active, again when the page comes back into view, and whenever the chat
// sees a `clawdle_*` tool go by (`nudge`, called from the same tool-event
// sites as the coding cards' — a canvas is presented by a tool, so that is
// the one event that means "a card may have just appeared"). No timer: what
// is drawn travels on the canvas's own stream, which only a card on screen
// opens (ClawdleChatCard). Nothing is asked while `active` is false or the
// page is hidden.
//
// A canvas is a card while its recorded presentation is `surface: "chat"`,
// at most MAX_CLAWDLE_CHAT_CARDS of them, newest first, and none older than
// a day. × puts one away in this browser (localStorage), by its id AND the
// presentation's time, so the agent presenting the same canvas again brings
// it back. The arrays handed back are the very ones held when nothing moved
// (docs/agents/chat.md's memo rule): the host is the chat popup.
//
// Also here: the canvas as a PNG file (`fetchCanvasPng`, the server's own
// snapshot — what the agent sees) and staged for a chat turn
// (`stageCanvasForChat`), for Clawdle's Ask in chat and the Create planner.

import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { safeCanvasId } from "./model";
import { CLAWDLE_API } from "./use-clawdle-canvas";

export interface ClawdleChatCard {
  id: string;
  title: string;
  /** When the canvas was presented in the chat (the box's clock). */
  ts: number;
}

export interface ClawdleChatCardsState {
  /** The canvases presented in the chat, newest first. */
  cards: ClawdleChatCard[];
  /** What is on screen: `cards` less the ones put away. */
  shown: ClawdleChatCard[];
  /** Read the list again (a `clawdle_*` tool went by). Stable. */
  nudge: () => void;
  /** Put a card away in this browser. */
  dismiss: (card: ClawdleChatCard) => void;
}

export const MAX_CLAWDLE_CHAT_CARDS = 2;
/** A presentation older than this is not a card any more. */
export const CLAWDLE_CHAT_CARD_MAX_AGE_MS = 24 * 60 * 60_000;
export const CLAWDLE_CHAT_DISMISSED_KEY = "clawbox:clawdle:chat-dismissed:v1";
/** A burst of tool events (start, result, the next call) costs one read. */
export const CLAWDLE_NUDGE_DEBOUNCE_MS = 250;
const MAX_DISMISSED = 50;

const NO_CARDS: ClawdleChatCard[] = [];

/** True when the tool the chat just saw is one of Clawdle's. */
export function isClawdleTool(name: string): boolean {
  return /clawdle_/i.test(name);
}

function dismissKey(card: ClawdleChatCard): string {
  return `${card.id}@${card.ts}`;
}

function readDismissed(): Set<string> {
  try {
    const raw = typeof window === "undefined" ? null : window.localStorage?.getItem(CLAWDLE_CHAT_DISMISSED_KEY);
    const list: unknown = raw ? JSON.parse(raw) : [];
    return new Set(Array.isArray(list) ? list.filter((k): k is string => typeof k === "string") : []);
  } catch {
    return new Set();
  }
}

function writeDismissed(keys: Set<string>): void {
  try {
    window.localStorage?.setItem(CLAWDLE_CHAT_DISMISSED_KEY, JSON.stringify([...keys].slice(-MAX_DISMISSED)));
  } catch {
    // Storage unavailable: the card stays put away for this page only.
  }
}

/** The list route's answer, as cards: presented in the chat, recent, newest first. */
export function chatCardsOf(body: unknown, now: number): ClawdleChatCard[] {
  const list = (body as { canvases?: unknown } | null)?.canvases;
  if (!Array.isArray(list)) return [];
  const cards: ClawdleChatCard[] = [];
  for (const entry of list) {
    const c = entry as { id?: unknown; title?: unknown; presented?: { surface?: unknown; ts?: unknown } | null };
    if (c?.presented?.surface !== "chat" || typeof c.presented.ts !== "number") continue;
    const id = safeCanvasId(c.id);
    if (!id || now - c.presented.ts > CLAWDLE_CHAT_CARD_MAX_AGE_MS) continue;
    cards.push({ id, title: typeof c.title === "string" ? c.title : "", ts: c.presented.ts });
  }
  return cards.sort((a, b) => b.ts - a.ts).slice(0, MAX_CLAWDLE_CHAT_CARDS);
}

function sameCards(a: readonly ClawdleChatCard[], b: readonly ClawdleChatCard[]): boolean {
  return a.length === b.length && a.every((c, i) => c.id === b[i].id && c.title === b[i].title && c.ts === b[i].ts);
}

export function useClawdleChatCards(active: boolean): ClawdleChatCardsState {
  const [cards, setCards] = useState<ClawdleChatCard[]>(NO_CARDS);
  const [dismissed, setDismissed] = useState<Set<string>>(readDismissed);
  const [probe, setProbe] = useState(0);
  const timer = useRef<ReturnType<typeof setTimeout> | null>(null);

  const nudge = useCallback(() => {
    if (timer.current) return;
    timer.current = setTimeout(() => {
      timer.current = null;
      setProbe((n) => n + 1);
    }, CLAWDLE_NUDGE_DEBOUNCE_MS);
  }, []);
  useEffect(() => () => { if (timer.current) clearTimeout(timer.current); }, []);

  // Back into view: one read, as the coding cards do.
  useEffect(() => {
    if (!active) return;
    const onVisible = () => { if (document.visibilityState === "visible") setProbe((n) => n + 1); };
    document.addEventListener("visibilitychange", onVisible);
    return () => document.removeEventListener("visibilitychange", onVisible);
  }, [active]);

  useEffect(() => {
    if (!active) {
      // eslint-disable-next-line react-hooks/set-state-in-effect -- the chat closed: its cards go with it
      setCards((prev) => (prev.length === 0 ? prev : NO_CARDS));
      return;
    }
    if (typeof document !== "undefined" && document.visibilityState === "hidden") return;
    // Only the latest read's answer is applied.
    let current = true;
    void (async () => {
      try {
        const res = await fetch(CLAWDLE_API, { cache: "no-store" });
        if (!res?.ok) return;
        const next = chatCardsOf(await res.json().catch(() => null), Date.now());
        if (current) setCards((prev) => (sameCards(prev, next) ? prev : next));
      } catch {
        // The cards are a convenience: the chat goes on without them.
      }
    })();
    return () => { current = false; };
  }, [active, probe]);

  const dismiss = useCallback((card: ClawdleChatCard) => {
    setDismissed((prev) => {
      const next = new Set(prev);
      next.add(dismissKey(card));
      writeDismissed(next);
      return next;
    });
  }, []);

  const shown = useMemo(() => {
    const left = cards.filter((c) => !dismissed.has(dismissKey(c)));
    return left.length === cards.length ? cards : left;
  }, [cards, dismissed]);

  return { cards, shown, nudge, dismiss };
}

/** A file name for the canvas's PNG, from its title. */
export function canvasFileName(title: string | null | undefined): string {
  const slug = (title ?? "").toLowerCase().normalize("NFKD").replace(/[^a-z0-9]+/g, "-").replace(/^-+|-+$/g, "").slice(0, 40);
  return `clawdle-${slug || "canvas"}.png`;
}

/**
 * The canvas as a PNG file: the server's snapshot (`…/<id>/snapshot`), the
 * same picture the agent sees. Throws with the server's sentence when it has one.
 */
export async function fetchCanvasPng(canvasId: string, title?: string | null): Promise<File> {
  const res = await fetch(`${CLAWDLE_API}/${encodeURIComponent(canvasId)}/snapshot`, { cache: "no-store" });
  if (!res.ok) {
    const body = (await res.json().catch(() => null)) as { error?: unknown } | null;
    throw new Error(typeof body?.error === "string" ? body.error : `HTTP ${res.status}`);
  }
  const blob = await res.blob();
  return new File([blob], canvasFileName(title), { type: "image/png" });
}

/** The canvas's PNG staged for a chat turn: `{name, path}` from chat/attachments, and the file. */
export async function stageCanvasForChat(canvasId: string, title?: string | null): Promise<{ name: string; path: string; file: File }> {
  const file = await fetchCanvasPng(canvasId, title);
  const form = new FormData();
  form.append("file", file, file.name);
  const res = await fetch("/setup-api/chat/attachments", { method: "POST", body: form });
  const json = (await res.json().catch(() => ({}))) as { name?: unknown; path?: unknown };
  const path = typeof json.path === "string" ? json.path.trim() : "";
  if (!res.ok || !path) throw new Error(`HTTP ${res.status}`);
  const name = typeof json.name === "string" && json.name.trim() ? json.name : file.name;
  return { name, path, file };
}
