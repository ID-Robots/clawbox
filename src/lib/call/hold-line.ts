import { withDeadline } from "./engine-simple";
import type { ScreenWord } from "./open-calls";

/**
 * The page's half of `open-calls.ts`: while its call is up it keeps one request
 * open at the box, which answers it at once when the assistant was asked to end
 * the call, to pause it, or to look at the screen that is shared in it. A
 * request that fails is asked again and never ends a call.
 */

const LIVE_PATH = "/setup-api/call/live";
/** After a failure, and never sooner than this after an answer that came back at once. */
const RETRY_MS = 1_500;
/** For a picture on its way: with the retry it stays under `CALL_END_WAIT_MS`, as an end, a pause or a stop asked for meanwhile waits behind it. */
const PICTURE_MS = 5_000;

/**
 * `onEndAsked` ends the call, or answers false: it goes on, and the box is told.
 * `onPauseAsked` pauses it, or answers false when it could not be.
 * `onScreenAsked` answers with one picture of the shared screen, or stops the sharing.
 * Returns what tells the box that the call is over: to be called once the microphone is off.
 */
export function holdCallLine(call: { callId: string; sessionKey: string }, onEndAsked: () => boolean, onPauseAsked: () => boolean, onScreenAsked: (what: "look" | "stop") => ScreenWord = () => "not_sharing"): () => void {
  const over = new AbortController();
  // `keepalive`: a page that is closing still gets its word out. Resolves to whether the box took it.
  const tell = (word: { stays?: true; paused?: true; screen?: ScreenWord } = {}) => {
    const limit = word.screen ? withDeadline(over.signal, PICTURE_MS) : null;
    return Promise.resolve(fetch(LIVE_PATH, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ callId: call.callId, ...word }),
      // A picture is more than the 64 KB a browser takes this way, and nobody waits for it once the call is over.
      ...(limit ? { signal: limit.signal } : { keepalive: true }),
    })).then((res) => res.ok).catch(() => false).finally(() => limit?.done()); // the box notices by itself a few seconds later
  };
  void (async () => {
    while (!over.signal.aborted) {
      const askedAt = Date.now();
      try {
        const res = await fetch(`${LIVE_PATH}?${new URLSearchParams(call)}`, { cache: "no-store", signal: over.signal });
        const said = res.ok ? ((await res.json()) as { end?: unknown; pause?: unknown; screen?: unknown }) : null;
        if (over.signal.aborted) return;
        if (said?.end === true) {
          if (onEndAsked()) return;
          // Not taken: the box would ask for the end again at once, and again.
          if (await tell({ stays: true })) continue;
        } else if (said?.pause === true) {
          if (await tell(onPauseAsked() ? { paused: true } : { stays: true })) continue;
        } else if (said?.screen === "look" || said?.screen === "stop") {
          if (await tell({ screen: onScreenAsked(said.screen) })) continue;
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
