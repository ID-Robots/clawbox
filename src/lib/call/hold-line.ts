/**
 * The page's half of `open-calls.ts`: while its call is up it keeps one request
 * open at the box, which answers it at once when the assistant was asked to end
 * the call, or to pause it. A request that fails is asked again and never ends a call.
 */

const LIVE_PATH = "/setup-api/call/live";
/** After a failure, and never sooner than this after an answer that came back at once. */
const RETRY_MS = 1_500;

/**
 * `onEndAsked` ends the call, or answers false: it goes on, and the box is told.
 * `onPauseAsked` pauses it, or answers false when it could not be.
 * Returns what tells the box that the call is over: to be called once the microphone is off.
 */
export function holdCallLine(call: { callId: string; sessionKey: string }, onEndAsked: () => boolean, onPauseAsked: () => boolean): () => void {
  const over = new AbortController();
  // `keepalive`: a page that is closing still gets its word out. Resolves to whether the box took it.
  const tell = (word?: "stays" | "paused") => Promise.resolve(fetch(LIVE_PATH, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ callId: call.callId, ...(word ? { [word]: true } : {}) }),
    keepalive: true,
  })).then((res) => res.ok).catch(() => false); // the box notices by itself a few seconds later
  void (async () => {
    while (!over.signal.aborted) {
      const askedAt = Date.now();
      try {
        const res = await fetch(`${LIVE_PATH}?${new URLSearchParams(call)}`, { cache: "no-store", signal: over.signal });
        const said = res.ok ? ((await res.json()) as { end?: unknown; pause?: unknown }) : null;
        if (over.signal.aborted) return;
        if (said?.end === true) {
          if (onEndAsked()) return;
          // Not taken: the box would ask for the end again at once, and again.
          if (await tell("stays")) continue;
        } else if (said?.pause === true) {
          if (await tell(onPauseAsked() ? "paused" : "stays")) continue;
        } else if (said && Date.now() - askedAt >= RETRY_MS) continue;
      } catch { /* the box is busy, or the call is over */ }
      await new Promise((resolve) => { setTimeout(resolve, RETRY_MS); });
    }
  })();
  return () => {
    over.abort();
    void tell();
  };
}
