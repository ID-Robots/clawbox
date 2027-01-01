"use client";

import { useEffect, useState } from "react";
import type { ReplySuggestionSource } from "@/lib/chat-reply-suggestions";

const ROUTE = "/setup-api/chat/suggestions";
/** Later than this nobody waits for them any more, whatever the box is doing. */
const ASK_TIMEOUT_MS = 15_000;

const boxSource: ReplySuggestionSource = {
  ask: async (sessionKey, answerId, signal) => {
    const res = await fetch(ROUTE, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ sessionKey, answerId }),
      // `any` is missing on phones still in use: without the time limit there.
      signal: AbortSignal.any?.([signal, AbortSignal.timeout(ASK_TIMEOUT_MS)]) ?? signal,
    });
    return res.ok ? ((await res.json()) as { suggestions?: unknown }).suggestions : [];
  },
};

/**
 * This box's suggested replies (TASK-3847), or undefined while the box has none
 * to offer: switched off, or a chat on an account they may not use. Read each
 * time the chat opens, whatever `windows` with chats of their own are open beside
 * it; until the box says yes the chat is what it was.
 */
export function useBoxReplySuggestions(open: boolean, windows = 0): ReplySuggestionSource | undefined {
  const [enabled, setEnabled] = useState(false);
  useEffect(() => {
    if (!open && !windows) return;
    const left = new AbortController();
    void (async () => {
      try {
        const res = await fetch(ROUTE, { signal: left.signal });
        const answer = res.ok ? ((await res.json()) as { enabled?: unknown }) : null;
        if (!left.signal.aborted) setEnabled(answer?.enabled === true);
      } catch { /* not answered: as it was */ }
    })();
    return () => left.abort();
  }, [open, windows]);
  return enabled ? boxSource : undefined;
}
