"use client";

import { useCallback, useEffect, useRef, useState } from "react";
import type { IncomingRing, RingReply } from "@/lib/call/ring-rules";
import { createCallTones } from "@/lib/call/tones";
import { uuid } from "@/lib/chat-history-cache";
import { CALL_SETTINGS_CHANGED_EVENT } from "@/lib/ui-events";

/**
 * What the assistant is ringing the owner about, for the pages they have open
 * (src/lib/call/ring.ts). The box is asked, here and not through the desktop's
 * notice ring, because the chat's own page has none, and what is shown and
 * said to the owner has to come from a route only they can read.
 */

const RING_PATH = "/setup-api/call/ring";
/** While the owner lets the assistant ring, and while they do not. */
export const RING_POLL_MS = 3_000;
export const RING_IDLE_POLL_MS = 60_000;
/** A request the box never answers must not stop the asking, or the buttons. */
const PATIENCE_MS = 8_000;

/** Which page answered: the box tells this one's second try, and its "failed", from another screen's. */
const PAGE = uuid();
const post = (id: string, reply: RingReply) => fetch(`${RING_PATH}/reply`, {
  method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ id, reply, by: PAGE }), signal: AbortSignal.timeout(PATIENCE_MS), keepalive: true,
});
/** The owner had pressed Answer, and there was no call after all: the assistant must not hear that there was. */
export const ringNotOpened = (id: string): void => { void post(id, "failed").catch(() => { /* the box says "answered", which was pressed */ }); };

export interface IncomingCallState {
  ring: IncomingRing | null;
  /** The box has not taken the answer yet. */
  busy: boolean;
  reply(reply: RingReply): void;
}

export function useIncomingCall({ enabled, onAnswered, onOver }: {
  enabled: boolean;
  /** The owner pressed Answer here and the box agrees that it was still ringing. Nothing else opens a call. */
  onAnswered: (ring: { id: string; about: string }) => void;
  /** It stopped ringing any other way: the text is on its way into the chat. */
  onOver: () => void;
}): IncomingCallState {
  const [ring, setRing] = useState<IncomingRing | null>(null);
  const [busy, setBusy] = useState(false);
  /** How many were settled here: what the box said before that is old. */
  const settled = useRef(0);
  const handlers = useRef({ onAnswered, onOver });
  useEffect(() => { handlers.current = { onAnswered, onOver }; });

  const shown = useRef<string | null>(null);
  /** Answer was pressed for this ring, and the box's word on it was lost. */
  const unheard = useRef<string | null>(null);
  /** The ring whose Answer is on its way to the box. */
  const asking = useRef<string | null>(null);
  const show = useCallback((next: IncomingRing | null) => {
    const ended = shown.current !== null && shown.current !== next?.id;
    if (ended && shown.current === unheard.current) ringNotOpened(unheard.current!);
    shown.current = next?.id ?? null;
    setRing((prev) => (prev?.id === next?.id ? prev : next));
    if (ended) handlers.current.onOver();
  }, []);

  useEffect(() => {
    if (!enabled) return;
    let gone = false;
    let timer: ReturnType<typeof setTimeout>;
    // Kept when a request fails: a slower pace could sleep through a whole ring.
    let every = RING_IDLE_POLL_MS;
    let latest = 0;
    const ask = async () => {
      clearTimeout(timer);
      const turn = ++latest;
      const before = settled.current;
      try {
        const res = await fetch(RING_PATH, { cache: "no-store", signal: AbortSignal.timeout(PATIENCE_MS) });
        const said = res.ok ? ((await res.json()) as { enabled?: unknown; ring?: IncomingRing | null }) : null;
        // A changed setting asks at once: the answer to the question before it is old.
        if (gone || turn !== latest) return;
        if (said) every = said.enabled === true ? RING_POLL_MS : RING_IDLE_POLL_MS;
        if (said && before === settled.current) show(said.ring ?? null);
      } catch { /* the box is busy: asked again */ }
      if (turn !== latest) return;
      clearTimeout(timer);
      if (!gone) timer = setTimeout(() => void ask(), every);
    };
    const now = () => void ask();
    now();
    window.addEventListener(CALL_SETTINGS_CHANGED_EVENT, now);
    // The page goes, and an Answer of its own may stand at the box: there will be no call.
    const takeBack = () => {
      const id = asking.current ?? unheard.current;
      asking.current = null;
      unheard.current = null;
      if (id) ringNotOpened(id);
    };
    window.addEventListener("pagehide", takeBack);
    return () => {
      gone = true;
      clearTimeout(timer);
      window.removeEventListener(CALL_SETTINGS_CHANGED_EVENT, now);
      window.removeEventListener("pagehide", takeBack);
      takeBack();
      shown.current = null;
      setRing(null);
    };
  }, [enabled, show]);

  const id = ring?.id ?? null;
  // Silent on a page nobody has touched yet: the browser allows no sound there.
  useEffect(() => (id ? createCallTones().ring() : undefined), [id]);

  const leftMs = useRef(0);
  useEffect(() => { leftMs.current = ring?.leftMs ?? 0; }, [ring]);
  // A page that lost the box hears of no end: the ring is over there by now.
  useEffect(() => {
    if (!id) return;
    const timer = setTimeout(() => show(null), leftMs.current);
    return () => clearTimeout(timer);
  }, [id, show]);

  const reply = useCallback(async (said: RingReply) => {
    if (!id || busy) return;
    setBusy(true);
    const wasUnheard = unheard.current === id;
    unheard.current = null;
    if (said === "answer") asking.current = id;
    let status = 0;
    let about = ring?.about ?? "";
    try {
      const res = await post(id, said);
      status = res.status;
      if (res.ok) about = ((await res.json()) as { about: string }).about;
    } catch { /* not taken: it goes on ringing, and can be pressed again */ }
    setBusy(false);
    if (said === "answer" && asking.current !== id) {
      // The page has gone meanwhile. Said again, in case the box heard "failed" before the Answer.
      if (status === 200) ringNotOpened(id);
      return;
    }
    asking.current = null;
    if (status !== 200 && status !== 409) {
      if (said !== "answer" && !wasUnheard) return;
      // Gone from the screen while the box was asked: nothing is left to press again.
      if (shown.current === id) unheard.current = id;
      else ringNotOpened(id);
      return;
    }
    settled.current++;
    shown.current = null;
    setRing(null);
    // The box had that earlier Answer, and there will be no call.
    if (status === 409 && wasUnheard) ringNotOpened(id);
    if (status === 200 && said === "answer") handlers.current.onAnswered({ id, about });
    else handlers.current.onOver();
  }, [id, busy, ring]);

  return { ring, busy, reply: (said) => void reply(said) };
}
