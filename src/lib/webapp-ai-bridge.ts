/**
 * The host half of the web app's door to the box's local AI (TASK-3509).
 *
 * A framed web app has an opaque origin and no session, so it cannot ask for
 * its own key. It posts `{ clawboxAi: { id } }` to window.parent; the page
 * that framed it (the desktop in src/app/page.tsx, or the standalone /app/[id]
 * page) matches the message to its iframe BY WINDOW IDENTITY — the rule of
 * src/lib/webapp-kv-bridge.ts — asks `/setup-api/local-ai/app-keys/issue` for
 * THAT frame's app with the signed-in person's session, and posts
 * `{ clawboxAiResult: { id, ok, key, baseUrl, error } }` back to that frame
 * only. The app then calls `${baseUrl}/chat/completions` with
 * `Authorization: Bearer <key>` (src/lib/local-ai-app-route.ts).
 *
 * Nothing here touches `window` or `document` at module load.
 */

import { WEBAPP_FRAME_ID_ATTR } from "@/lib/webapp-kv-bridge";

export interface WebappAiResult {
  id: string;
  ok: boolean;
  key?: string;
  baseUrl?: string;
  error?: string;
}

/**
 * Ask the box for `appId`'s key — the app the frame belongs to, never one the
 * message names. `baseUrl` comes back absolute on the page's own origin, which
 * is the address the app's frame reaches the box at too.
 */
export async function requestWebappAiKey(appId: string, id: string): Promise<WebappAiResult> {
  try {
    const res = await fetch("/setup-api/local-ai/app-keys/issue", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ app: appId }),
    });
    const data = (await res.json().catch(() => ({}))) as { key?: unknown; baseUrl?: unknown; code?: unknown; error?: unknown };
    if (!res.ok || typeof data.key !== "string" || typeof data.baseUrl !== "string") {
      const error = typeof data.code === "string" ? data.code : typeof data.error === "string" ? data.error : `request failed (${res.status})`;
      return { id, ok: false, error };
    }
    return { id, ok: true, key: data.key, baseUrl: new URL(data.baseUrl, window.location.origin).href };
  } catch {
    return { id, ok: false, error: "request failed" };
  }
}

/**
 * Answer `clawboxAi` messages from the webapp iframes on this page. Call once
 * per page; returns the detach function, for a `useEffect`. The reply goes
 * with target "*" (a sandboxed frame's origin is "null"); the `event.source`
 * check is what scopes it to the one frame that asked.
 */
export function attachWebappAiBridge(): () => void {
  const onMessage = (event: MessageEvent) => {
    const req = (event.data as { clawboxAi?: unknown } | null)?.clawboxAi;
    if (!req || typeof req !== "object" || !event.source) return;
    const { id } = req as { id?: unknown };
    if (typeof id !== "string") return;
    const frames = Array.from(document.querySelectorAll<HTMLIFrameElement>(`iframe[${WEBAPP_FRAME_ID_ATTR}]`));
    const frame = frames.find((f) => f.contentWindow === event.source);
    const appId = frame?.getAttribute(WEBAPP_FRAME_ID_ATTR);
    if (!appId) return;
    const source = event.source as Window;
    void requestWebappAiKey(appId, id).then((result) => {
      source.postMessage({ clawboxAiResult: result }, "*");
    });
  };
  window.addEventListener("message", onMessage);
  return () => window.removeEventListener("message", onMessage);
}
