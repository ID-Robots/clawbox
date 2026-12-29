/**
 * The page's half of `open-calls.ts`: while its call is up it keeps one request
 * open at the box, which answers it at once when the assistant was asked to end
 * the call. A request that fails is asked again and never ends a call. It says
 * which desktop the call is on, so that what is asked for in it moves that one.
 */

import { thisDesktop } from "../this-desktop";

const LIVE_PATH = "/setup-api/call/live";
/** After a failure, and never sooner than this after an answer that came back at once. */
const RETRY_MS = 1_500;

/**
 * `onEndAsked` ends the call, or answers false: it goes on, and the box is told.
 * Returns what tells the box that the call is over: to be called once the microphone is off.
 */
export function holdCallLine(call: { callId: string; sessionKey: string }, onEndAsked: () => boolean): () => void {
  const over = new AbortController();
  // `keepalive`: a page that is closing still gets its word out. Resolves to whether the box took it.
  const tell = (stays: boolean) => Promise.resolve(fetch(LIVE_PATH, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ callId: call.callId, ...(stays ? { stays } : {}) }),
    keepalive: true,
  })).then((res) => res.ok).catch(() => false); // the box notices by itself a few seconds later
  void (async () => {
    while (!over.signal.aborted) {
      const askedAt = Date.now();
      const desk = thisDesktop();
      try {
        const res = await fetch(`${LIVE_PATH}?${new URLSearchParams({ ...call, ...(desk ? { desk } : {}) })}`, { cache: "no-store", signal: over.signal });
        const said = res.ok ? ((await res.json()) as { end?: unknown }) : null;
        if (over.signal.aborted) return;
        if (said?.end === true) {
          if (onEndAsked()) return;
          // Not taken: the box would ask for the end again at once, and again.
          if (await tell(true)) continue;
        } else if (said && Date.now() - askedAt >= RETRY_MS) continue;
      } catch { /* the box is busy, or the call is over */ }
      await new Promise((resolve) => { setTimeout(resolve, RETRY_MS); });
    }
  })();
  return () => {
    over.abort();
    void tell(false);
  };
}
