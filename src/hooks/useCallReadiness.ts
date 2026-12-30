"use client";

import { useEffect, useState } from "react";
import type { CallReadiness } from "@/lib/call/pick";
import { CALL_SETTINGS_CHANGED_EVENT, onProvidersChanged, VOICE_SETTINGS_CHANGED_EVENT } from "@/lib/ui-events";

/**
 * What a call would use on this box, for the button in the chat's header and
 * for Settings → Voice. Asked in the background and never waited for: the chat
 * works the same with the answer, without it, or with none ever coming.
 */

/** The gateway had not answered yet: ask again, for as long as it may take to start. */
const PENDING_RETRY_MS = 10_000;
const PENDING_TRIES = 15;
/** Back on this tab after longer than this: the owner may have signed in elsewhere. */
const STALE_MS = 60_000;

function parse(value: unknown): CallReadiness | null {
  if (!value || typeof value !== "object") return null;
  const body = value as Partial<CallReadiness>;
  const known = body.engine === null || body.engine === "openclaw-live" || body.engine === "clawbox-ai-live" || body.engine === "simple";
  return known && body.available && typeof body.available === "object" ? (body as CallReadiness) : null;
}

/** One question to the box; null when it gave no usable answer. */
export async function askCallReadiness(sessionKey: string, { fresh = false, signal }: { fresh?: boolean; signal?: AbortSignal } = {}): Promise<CallReadiness | null> {
  try {
    const query = new URLSearchParams({ sessionKey, ...(fresh ? { fresh: "1" } : {}) });
    const res = await fetch(`/setup-api/call/readiness?${query}`, { cache: "no-store", signal });
    return res.ok ? parse(await res.json()) : null;
  } catch {
    return null;
  }
}

export function useCallReadiness({ enabled, sessionKey }: { enabled: boolean; sessionKey: string }): CallReadiness | null {
  const [held, setHeld] = useState<{ key: string; readiness: CallReadiness } | null>(null);

  useEffect(() => {
    if (!enabled) return;
    let gone = false;
    let at = 0;
    let tries = 0;
    let retry: ReturnType<typeof setTimeout> | undefined;
    // Only the newest question may answer: a slow one from before a sign-in
    // would otherwise put the old engine back.
    let turn = 0;
    const load = async (fresh: boolean) => {
      const mine = ++turn;
      clearTimeout(retry);
      at = Date.now();
      const answer = await askCallReadiness(sessionKey, { fresh }); // none: the button stays as it was
      if (gone || mine !== turn) return;
      // While the box is still asking its gateway, what it said last stands: a
      // sign-in must not take the button away for as long as that may take. Not
      // an engine the owner has just chosen against, though.
      if (answer) setHeld((before) => {
        const prev = before?.key === sessionKey ? before.readiness : null;
        const readiness = answer.pending && prev?.engine && (answer.preference === "auto" || answer.preference === prev.engine)
          ? { ...answer, engine: prev.engine, assistantName: prev.assistantName }
          : answer;
        return { key: sessionKey, readiness };
      });
      // ClawBox AI had not answered yet: what it has may still change the engine, or the minutes shown.
      // A call open there is asked about until it is over, however long it goes on.
      const open = answer?.clawboxAi?.reason === "call_active";
      if (open || ((!answer || answer.pending || answer.clawboxAi === null) && ++tries < PENDING_TRIES)) retry = setTimeout(() => void load(false), PENDING_RETRY_MS);
    };
    void load(false);
    const reread = () => { tries = 0; void load(true); };
    const onVisible = () => {
      if (document.visibilityState === "visible" && Date.now() - at > STALE_MS) { tries = 0; void load(false); }
    };
    window.addEventListener(CALL_SETTINGS_CHANGED_EVENT, reread);
    window.addEventListener(VOICE_SETTINGS_CHANGED_EVENT, reread);
    document.addEventListener("visibilitychange", onVisible);
    const offProviders = onProvidersChanged(reread);
    return () => {
      gone = true;
      clearTimeout(retry);
      window.removeEventListener(CALL_SETTINGS_CHANGED_EVENT, reread);
      window.removeEventListener(VOICE_SETTINGS_CHANGED_EVENT, reread);
      document.removeEventListener("visibilitychange", onVisible);
      offProviders();
    };
  }, [enabled, sessionKey]);

  // Kept while the chat is away or reconnecting, but never for another
  // conversation: a call there would go out under this one's name and engine.
  return held?.key === sessionKey ? held.readiness : null;
}
