/**
 * The host half of the web app's door to the box's local AI (TASK-3509).
 *
 * A framed web app has an opaque origin and no session, so it cannot ask for
 * its own key. It posts `{ clawboxAi: { id } }` to window.parent with a
 * MessagePort of its own; the page
 * that framed it (the desktop in src/app/page.tsx, or the standalone /app/[id]
 * page) matches the message to its iframe BY WINDOW IDENTITY — the rule of
 * src/lib/webapp-kv-bridge.ts — asks `/setup-api/local-ai/app-keys/issue` for
 * THAT frame's app with the signed-in person's session, and posts
 * `{ clawboxAiResult: { id, ok, key, baseUrl, error } }` back on that port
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
 * per page; returns the detach function, for a `useEffect`.
 * Only a sandboxed document is answered (origin "null", src/lib/webapp-sandbox.ts):
 * a page with an origin of its own — one a proxied `/apps/<id>/` frame, which
 * carries no sandbox attribute, went on to — is not. A page the app's own
 * frame navigates to is sandboxed by that frame too and cannot be told apart
 * from the app: the key is attribution, not isolation. The answer goes
 * on the MessagePort the request carried, never to the frame's window: a frame
 * keeps its window when its document changes, and a port reaches only the
 * document that made it, so a page loaded while the key was being issued
 * never receives it.
 */
export function attachWebappAiBridge(): () => void {
  const onMessage = (event: MessageEvent) => {
    const req = (event.data as { clawboxAi?: unknown } | null)?.clawboxAi;
    if (!req || typeof req !== "object" || !event.source || event.origin !== "null") return;
    const { id } = req as { id?: unknown };
    const port = event.ports[0];
    if (typeof id !== "string" || !port) return;
    const frames = Array.from(document.querySelectorAll<HTMLIFrameElement>(`iframe[${WEBAPP_FRAME_ID_ATTR}]`));
    const frame = frames.find((f) => f.contentWindow === event.source);
    const appId = frame?.getAttribute(WEBAPP_FRAME_ID_ATTR);
    if (!appId) return;
    void requestWebappAiKey(appId, id).then((result) => {
      port.postMessage({ clawboxAiResult: result });
    });
  };
  window.addEventListener("message", onMessage);
  return () => window.removeEventListener("message", onMessage);
}
