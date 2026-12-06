/**
 * The box's own picture of ONE frame's page (TASK-3124), for the frames that
 * cannot draw themselves — the PDF viewer, a page that is not HTML, an app
 * whose own policy refuses the guest script (src/lib/screenshot/frame-capture.ts).
 *
 * The box's desktop browser — the Chromium on the remote-desktop display,
 * whose DevTools port src/lib/desktop-browser-config.ts names — loads the
 * page in a THROWAWAY browser context (nothing of the owner's profile, no
 * cookie of theirs, gone when the picture is taken, and on its own when this
 * connection drops: `disposeOnDetach`) in a minimized window, at the frame's
 * size and scale, and hands back one `Page.captureScreenshot`. A hidden
 * target would be tidier, but Chromium draws nothing for one and the capture
 * never returns (measured on a Jetson, Chromium 153); a minimized window is
 * drawn. Never the kiosk's Chrome: a new window there is a fullscreen window
 * on the owner's physical display.
 *
 * The page is the box's own, on loopback, and only at a path the desktop
 * itself frames (`desktopFramePath`, checked again on the page it lands on).
 * It needs the owner's session — an app's window, a web app, a file — so the
 * context carries a session cookie minted for this one picture, two minutes
 * long, never the owner's own. Downloads are refused in it.
 *
 * Kiosk-tabs' pattern (src/lib/kiosk-tabs.ts): Node's global WebSocket, the
 * socket URL rebuilt from the loopback endpoint and a validated id rather than
 * taken from Chrome's answer, one deadline for the whole exchange, and the PNG
 * checked by its signature. One picture at a time: several frames in one
 * capture queue rather than open several windows at once on a small box.
 */
import { createSessionCookie, getSessionGeneration, getSessionSigningSecret } from "./auth";
import { cdpEndpoint, readDesktopBrowserConfig } from "./desktop-browser-config";
import { PNG_MAGIC } from "./kiosk-tabs";
import { envPort } from "./port-probe";
import { desktopFramePath } from "./screenshot/frame-capture";

/** The whole exchange's ceiling, from the socket opening to the PNG. */
export const FRAME_RENDER_TIMEOUT_MS = 10_000;
/** How long the page has to fire `load`. */
const LOAD_TIMEOUT_MS = 6_000;
/** After `load`: a script's first paint, the PDF viewer's first page. */
const SETTLE_MS = 1_000;
/** The minted session's life: the picture takes seconds, and the context is gone after it. */
const RENDER_SESSION_SECONDS = 120;
const BROWSER_ID_RE = /\/devtools\/browser\/([A-Za-z0-9-]{1,128})$/;

export interface FrameRenderRequest {
  /** A path `desktopFramePath` accepts, query included. */
  path: string;
  width: number;
  height: number;
  dpr: number;
}

/** The web server as the box itself reaches it. */
export function ownOrigin(): string {
  // As a URL's origin reads it: port 80 is no port at all.
  return new URL(`http://127.0.0.1:${envPort(process.env.PORT, 80)}`).origin;
}

interface CdpMessage {
  id?: number;
  method?: string;
  sessionId?: string;
  result?: Record<string, unknown>;
  error?: { message?: string };
  params?: Record<string, unknown>;
}

/** One browser-level DevTools connection: commands by id, events to whoever waits for them. */
class Cdp {
  private seq = 0;
  private readonly replies = new Map<number, (msg: CdpMessage) => void>();
  private readonly waiters = new Set<(msg: CdpMessage) => void>();
  private constructor(private readonly ws: WebSocket) {
    // A socket that closes under a command fails it rather than leaving it to the deadline.
    ws.addEventListener("close", () => {
      for (const reply of this.replies.values()) reply({ error: { message: "devtools socket closed" } });
      this.replies.clear();
    });
    ws.addEventListener("message", (event) => {
      let msg: CdpMessage;
      try {
        msg = JSON.parse(String(event.data));
      } catch {
        return;
      }
      if (typeof msg.id === "number") {
        this.replies.get(msg.id)?.(msg);
        this.replies.delete(msg.id);
      } else {
        for (const waiter of this.waiters) waiter(msg);
      }
    });
  }

  static open(url: string, signal: AbortSignal): Promise<Cdp> {
    return new Promise((resolve, reject) => {
      const ws = new WebSocket(url);
      const fail = () => reject(new Error("devtools socket closed"));
      ws.addEventListener("open", () => resolve(new Cdp(ws)), { once: true });
      ws.addEventListener("error", fail, { once: true });
      signal.addEventListener("abort", () => {
        fail();
        ws.close();
      }, { once: true });
    });
  }

  send(method: string, params: Record<string, unknown> = {}, sessionId?: string): Promise<Record<string, unknown>> {
    return new Promise((resolve, reject) => {
      const id = ++this.seq;
      this.replies.set(id, (msg) => (msg.error ? reject(new Error(msg.error.message ?? method)) : resolve(msg.result ?? {})));
      this.ws.send(JSON.stringify({ id, method, params, ...(sessionId ? { sessionId } : {}) }));
    });
  }

  /** Every event, for as long as the connection lives. */
  on(listener: (msg: CdpMessage) => void): void {
    this.waiters.add(listener);
  }

  /** The next event `match` accepts, or null after `ms`. */
  event(match: (msg: CdpMessage) => boolean, ms: number): Promise<CdpMessage | null> {
    return new Promise((resolve) => {
      const waiter = (msg: CdpMessage) => {
        if (!match(msg)) return;
        clearTimeout(timer);
        this.waiters.delete(waiter);
        resolve(msg);
      };
      const timer = setTimeout(() => {
        this.waiters.delete(waiter);
        resolve(null);
      }, ms);
      this.waiters.add(waiter);
    });
  }

  close(): void {
    try {
      this.ws.close();
    } catch {
      // Already closing.
    }
  }
}

/** The browser-level socket of the desktop browser, rebuilt from its loopback endpoint; null when nothing answers. */
async function browserSocketUrl(): Promise<string | null> {
  const endpoint = cdpEndpoint(await readDesktopBrowserConfig());
  try {
    const res = await fetch(`${endpoint}/json/version`, { signal: AbortSignal.timeout(1_500), cache: "no-store" });
    if (!res.ok) return null;
    const info = (await res.json()) as { webSocketDebuggerUrl?: unknown };
    const id = typeof info.webSocketDebuggerUrl === "string" ? BROWSER_ID_RE.exec(info.webSocketDebuggerUrl)?.[1] : null;
    return id ? `${endpoint.replace(/^http:/, "ws:")}/devtools/browser/${id}` : null;
  } catch {
    return null;
  }
}

async function render(cdp: Cdp, req: FrameRenderRequest, cookie: string): Promise<Buffer | null> {
  const origin = ownOrigin();
  const { browserContextId } = (await cdp.send("Target.createBrowserContext", { disposeOnDetach: true })) as { browserContextId?: string };
  if (typeof browserContextId !== "string") return null;
  try {
    await cdp.send("Browser.setDownloadBehavior", { behavior: "deny", browserContextId });
    await cdp.send("Storage.setCookies", {
      browserContextId,
      cookies: [{ name: "clawbox_session", value: cookie, url: `${origin}/`, path: "/", httpOnly: true, sameSite: "Lax" }],
    });
    const { targetId } = (await cdp.send("Target.createTarget", {
      url: "about:blank",
      browserContextId,
      newWindow: true,
      background: true,
      windowState: "minimized",
    })) as { targetId?: string };
    if (typeof targetId !== "string") return null;
    const { sessionId } = (await cdp.send("Target.attachToTarget", { targetId, flatten: true })) as { sessionId?: string };
    if (typeof sessionId !== "string") return null;
    await cdp.send("Emulation.setDeviceMetricsOverride", { width: req.width, height: req.height, deviceScaleFactor: req.dpr, mobile: false }, sessionId);
    await cdp.send("Page.enable", {}, sessionId);
    // The minted session is a cookie of the box's HOST, and a cookie does not
    // tell ports apart: a redirect the app answers with, or a navigation it
    // starts, to another listener on that host would carry it there. Every
    // request of the page, and of every frame or worker it opens (each held
    // until it is guarded), waits here; one for that host on any other origin
    // is refused before it leaves the browser.
    const host = new URL(origin).hostname;
    const guard = async (session: string) => {
      await cdp.send("Fetch.enable", { patterns: [{ urlPattern: "*", requestStage: "Request" }] }, session);
      await cdp.send("Target.setAutoAttach", { autoAttach: true, waitForDebuggerOnStart: true, flatten: true }, session);
    };
    cdp.on((msg) => {
      const params = msg.params ?? {};
      if (msg.method === "Fetch.requestPaused" && typeof params.requestId === "string") {
        let off = true;
        try {
          const to = new URL(String((params.request as { url?: unknown } | undefined)?.url));
          off = to.hostname === host && to.origin !== origin;
        } catch {
          // Unreadable: refused.
        }
        const reply = off ? { requestId: params.requestId, errorReason: "BlockedByClient" } : { requestId: params.requestId };
        cdp.send(off ? "Fetch.failRequest" : "Fetch.continueRequest", reply, msg.sessionId).catch(() => undefined);
      } else if (msg.method === "Target.attachedToTarget" && typeof params.sessionId === "string") {
        const child = params.sessionId;
        // A child that could not be guarded is never let run.
        guard(child).then(() => cdp.send("Runtime.runIfWaitingForDebugger", {}, child), () => undefined).catch(() => undefined);
      }
    });
    await guard(sessionId);
    const loaded = cdp.event((msg) => msg.method === "Page.loadEventFired" && msg.sessionId === sessionId, LOAD_TIMEOUT_MS);
    const nav = (await cdp.send("Page.navigate", { url: `${origin}${req.path}` }, sessionId)) as { errorText?: unknown };
    if (nav.errorText) return null;
    if (!(await loaded)) return null;
    await new Promise((resolve) => setTimeout(resolve, SETTLE_MS));
    // Where the page landed must still be one the desktop frames: a session
    // that did not take ends on /login, and that is no picture of the frame.
    const history = (await cdp.send("Page.getNavigationHistory", {}, sessionId)) as { currentIndex?: number; entries?: { url?: string }[] };
    const landed = history.entries?.[history.currentIndex ?? -1]?.url ?? "";
    if (!desktopFramePath(landed, origin)) return null;
    const shot = (await cdp.send("Page.captureScreenshot", { format: "png" }, sessionId)) as { data?: unknown };
    const png = typeof shot.data === "string" ? Buffer.from(shot.data, "base64") : null;
    return png && png.subarray(0, PNG_MAGIC.length).equals(PNG_MAGIC) ? png : null;
  } finally {
    await cdp.send("Target.disposeBrowserContext", { browserContextId }).catch(() => undefined);
  }
}

let queue: Promise<unknown> = Promise.resolve();

/**
 * The PNG of `req.path` as the frame would show it, or null: no desktop
 * browser, a path the desktop does not frame, a page that did not load or
 * landed elsewhere, past FRAME_RENDER_TIMEOUT_MS, or `signal` aborted
 * before its turn came. Never throws.
 */
export function renderFramePage(req: FrameRenderRequest, signal?: AbortSignal): Promise<Buffer | null> {
  // A desktop that gave up waiting (its own timeout, the tab gone) is not drawn for.
  const run = queue.then(() => (signal?.aborted ? null : renderNow(req)));
  queue = run.catch(() => null);
  return run;
}

async function renderNow(req: FrameRenderRequest): Promise<Buffer | null> {
  if (typeof WebSocket === "undefined" || desktopFramePath(req.path, ownOrigin()) !== req.path) return null;
  const secret = await getSessionSigningSecret().catch(() => null);
  if (!secret) return null;
  const url = await browserSocketUrl();
  if (!url) return null;
  const deadline = AbortSignal.timeout(FRAME_RENDER_TIMEOUT_MS);
  let cdp: Cdp | null = null;
  try {
    cdp = await Cdp.open(url, deadline);
    const timedOut = new Promise<null>((resolve) => deadline.addEventListener("abort", () => resolve(null), { once: true }));
    const cookie = createSessionCookie(RENDER_SESSION_SECONDS, secret, await getSessionGeneration());
    return await Promise.race([render(cdp, req, cookie), timedOut]);
  } catch {
    return null;
  } finally {
    cdp?.close();
  }
}
