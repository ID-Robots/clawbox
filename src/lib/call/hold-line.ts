/**
 * The page's half of `open-calls.ts`: while its call is up it keeps one request
 * open at the box, which answers it at once when the assistant was asked to end
 * the call. A request that fails is asked again and never ends a call.
 */

const LIVE_PATH = "/setup-api/call/live";
/** After a failure, and never sooner than this after an answer that came back at once. */
const RETRY_MS = 1_500;

/** Returns what tells the box that the call is over: to be called once the microphone is off. */
export function holdCallLine(call: { callId: string; sessionKey: string }, onEndAsked: () => void): () => void {
  const over = new AbortController();
  void (async () => {
    while (!over.signal.aborted) {
      const askedAt = Date.now();
      try {
        const res = await fetch(`${LIVE_PATH}?${new URLSearchParams(call)}`, { cache: "no-store", signal: over.signal });
        const said = res.ok ? ((await res.json()) as { end?: unknown }) : null;
        if (over.signal.aborted) return;
        if (said?.end === true) { onEndAsked(); return; }
        if (said && Date.now() - askedAt >= RETRY_MS) continue;
      } catch { /* the box is busy, or the call is over */ }
      await new Promise((resolve) => { setTimeout(resolve, RETRY_MS); });
    }
  })();
  return () => {
    over.abort();
    // `keepalive`: a page that is closing still gets its word out.
    void Promise.resolve(fetch(LIVE_PATH, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ callId: call.callId }),
      keepalive: true,
    })).catch(() => { /* the box notices by itself a few seconds later */ });
  };
}
