"use client";

import { useCallback, useEffect, useRef, useState } from "react";
import type { IncomingRing, RingReply } from "@/lib/call/ring-rules";
import { createCallTones } from "@/lib/call/tones";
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

export interface IncomingCallState {
  ring: IncomingRing | null;
  /** The box has not taken the answer yet. */
  busy: boolean;
  reply(reply: RingReply): void;
}

export function useIncomingCall({ enabled, onAnswered, onOver }: {
  enabled: boolean;
  /** The owner pressed Answer here and the box agrees that it was still ringing. Nothing else opens a call. */
  onAnswered: (about: string) => void;
  /** It stopped ringing any other way: the text is on its way into the chat. */
  onOver: () => void;
}): IncomingCallState {
  const [ring, setRing] = useState<IncomingRing | null>(null);
  const [busy, setBusy] = useState(false);
  /** Settled here: an answer from a moment before must not bring it back. */
  const doneRef = useRef<string | null>(null);
  const handlers = useRef({ onAnswered, onOver });
  useEffect(() => { handlers.current = { onAnswered, onOver }; });

  const shown = useRef<string | null>(null);
  const show = useCallback((next: IncomingRing | null) => {
    if (next?.id === doneRef.current) next = null;
    const ended = shown.current !== null && shown.current !== next?.id && shown.current !== doneRef.current;
    shown.current = next?.id ?? null;
    setRing((prev) => (prev?.id === next?.id ? prev : next));
    if (ended) handlers.current.onOver();
  }, []);

  useEffect(() => {
    if (!enabled) return;
    let gone = false;
    let timer: ReturnType<typeof setTimeout>;
    const ask = async () => {
      clearTimeout(timer);
      let every = RING_IDLE_POLL_MS;
      try {
        const res = await fetch(RING_PATH, { cache: "no-store" });
        const said = res.ok ? ((await res.json()) as { enabled?: unknown; ring?: IncomingRing | null }) : null;
        if (gone) return;
        if (said?.enabled === true) every = RING_POLL_MS;
        if (said) show(said.ring ?? null);
      } catch { /* the box is busy: asked again */ }
      clearTimeout(timer);
      if (!gone) timer = setTimeout(() => void ask(), every);
    };
    const now = () => void ask();
    now();
    window.addEventListener(CALL_SETTINGS_CHANGED_EVENT, now);
    return () => {
      gone = true;
      clearTimeout(timer);
      window.removeEventListener(CALL_SETTINGS_CHANGED_EVENT, now);
      shown.current = null;
      setRing(null);
    };
  }, [enabled, show]);

  const id = ring?.id ?? null;
  // Silent on a page nobody has touched yet: the browser allows no sound there.
  useEffect(() => (id ? createCallTones().ring() : undefined), [id]);

  const reply = useCallback(async (said: RingReply) => {
    if (!id || busy) return;
    setBusy(true);
    let status = 0;
    let about = "";
    try {
      const res = await fetch(`${RING_PATH}/reply`, { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ id, reply: said }) });
      status = res.status;
      if (res.ok) about = ((await res.json()) as { about: string }).about;
    } catch { /* not taken: it goes on ringing, and can be pressed again */ }
    setBusy(false);
    if (status !== 200 && status !== 409) return;
    doneRef.current = id;
    show(null);
    if (status === 200 && said === "answer") handlers.current.onAnswered(about);
    else handlers.current.onOver();
  }, [id, busy, show]);

  return { ring, busy, reply: (said) => void reply(said) };
}
