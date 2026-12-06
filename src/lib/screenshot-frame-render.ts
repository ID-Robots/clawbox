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
 * itself frames (`desktopFramePath`, checked again on the page it lands on,
 * which must still show what was asked for: the same app, web app or file).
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
import { lookup } from "node:dns/promises";
import net from "node:net";
import os from "node:os";
import { createSessionCookie, getSessionGeneration, getSessionSigningSecret } from "./auth";
import { cdpEndpoint, readDesktopBrowserConfig } from "./desktop-browser-config";
import { isAllowedHostname } from "./host-allowlist";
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
/** How long a host name the page asks for may take to resolve before its request is refused. */
const LOOKUP_TIMEOUT_MS = 2_000;

/**
 * Loopback, "this host", private, shared (CGNAT, Tailscale's range),
 * link-local and unique-local addresses: the box itself and the networks it
 * sits in, which the owner's own browser — on the far side of the tunnel, say
 * — may not reach at all. The render never reaches them on another origin.
 */
const LOCAL_NETS = new net.BlockList();
for (const [address, prefix] of [["0.0.0.0", 8], ["10.0.0.0", 8], ["100.64.0.0", 10], ["127.0.0.0", 8], ["169.254.0.0", 16], ["172.16.0.0", 12], ["192.168.0.0", 16]] as const) { // public-hygiene: allow address ranges, not hosts
  LOCAL_NETS.addSubnet(address, prefix, "ipv4");
}
for (const [address, prefix] of [["::", 128], ["::1", 128], ["fc00::", 7], ["fe80::", 10]] as const) LOCAL_NETS.addSubnet(address, prefix, "ipv6");

/** Every address of the box's own interfaces, a public one included. */
function ownAddresses(): net.BlockList {
  const own = new net.BlockList();
  for (const list of Object.values(os.networkInterfaces())) {
    for (const entry of list ?? []) {
      const family = net.isIP(entry.address.replace(/%.*$/, ""));
      if (family) own.addAddress(entry.address.replace(/%.*$/, ""), family === 6 ? "ipv6" : "ipv4");
    }
  }
  return own;
}

/**
 * Is `hostname` (a URL's) the box itself or a host of its networks? An
 * address is read as it is; a name is the box's own (localhost, `.local`,
 * its node and tunnel names — host-allowlist.ts), a bare one-label name (a
 * LAN's), or one that resolves to such an address. A name that does not
 * resolve in time counts as local: refused, never guessed.
 */
async function localHost(hostname: string, own: net.BlockList): Promise<boolean> {
  const name = hostname.replace(/^\[|\]$/g, "").replace(/\.$/, "").toLowerCase();
  const local = (address: string) => {
    const family = net.isIP(address) === 6 ? "ipv6" : "ipv4";
    return LOCAL_NETS.check(address, family) || own.check(address, family);
  };
  if (net.isIP(name)) return local(name);
  if (!name.includes(".") || name === "localhost" || name.endsWith(".localhost") || isAllowedHostname(name)) return true;
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    const late = new Promise<never>((_, reject) => {
      timer = setTimeout(() => reject(new Error("lookup timed out")), LOOKUP_TIMEOUT_MS);
    });
    const addresses = await Promise.race([lookup(name, { all: true, verbatim: true }), late]);
    return addresses.length === 0 || addresses.some((entry) => !net.isIP(entry.address) || local(entry.address));
  } catch {
    return true;
  } finally {
    clearTimeout(timer);
  }
}

/** A listener on loopback that drops every connection: the proxy of the render's context. */
function sink(): Promise<net.Server> {
  return new Promise((resolve, reject) => {
    const server = net.createServer((socket) => socket.destroy());
    server.once("error", reject);
    server.listen(0, "127.0.0.1", () => resolve(server));
  });
}

/**
 * What a desktop-frame path shows — one app's own server, one standalone app
 * page, one web app, one file — so the page the render lands on can be held
 * to the window it was asked for: a redirect to another app, or to another of
 * the owner's files, is no picture of this one.
 */
function frameResource(path: string): string {
  const url = new URL(path, "http://box.invalid");
  const app = /^\/apps\/([^/]+)/.exec(url.pathname)?.[1];
  if (app) return `apps/${app}`;
  if (url.pathname === "/setup-api/webapps" || url.pathname === "/setup-api/webapps/") return `webapp ${url.searchParams.get("app")}`;
  return url.pathname;
}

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
  private closed = false;
  private constructor(private readonly ws: WebSocket) {
    // A socket that closes under a command fails it rather than leaving it to the deadline.
    ws.addEventListener("close", () => {
      this.closed = true;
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
    // A closed socket drops what is sent and answers nothing: the command fails
    // now, so the cleanup that follows it (the context, the proxy) still runs.
    if (this.closed) return Promise.reject(new Error("devtools socket closed"));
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
  const proxy = await sink();
  try {
    return await renderThrough(cdp, req, cookie, `http://127.0.0.1:${(proxy.address() as net.AddressInfo).port}`);
  } finally {
    proxy.close();
  }
}

async function renderThrough(cdp: Cdp, req: FrameRenderRequest, cookie: string, proxyServer: string): Promise<Buffer | null> {
  const origin = ownOrigin();
  const framed = new URL(origin);
  // What no request guard below can see — a WebSocket's handshake, a shared
  // worker's fetch (both measured: Chrome's Fetch domain does not pause them)
  // — still goes through the context's proxy, a sink that drops every
  // connection, for every loopback host but the framed origin itself. Chrome
  // reads the bypass list last rule first: the framed origin goes direct,
  // the rest of loopback (`<-loopback>`) to the sink, anything else direct.
  const { browserContextId } = (await cdp.send("Target.createBrowserContext", {
    disposeOnDetach: true,
    proxyServer,
    proxyBypassList: `*;<-loopback>;${framed.hostname}:${framed.port || "80"}`,
  })) as { browserContextId?: string };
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
    // starts, to another listener on that host would carry it there. And the
    // render runs ON the box, inside its networks, which the owner's own
    // browser may not reach. Every request of the page, and of every frame or
    // worker it opens (each held until it is guarded), waits here; one on any
    // other origin for the box itself or a host of its networks (`localHost`)
    // is refused before it leaves the browser.
    const own = ownAddresses();
    const verdicts = new Map<string, Promise<boolean>>();
    const refused = async (raw: string) => {
      let to: URL;
      try {
        to = new URL(raw);
      } catch {
        return true;
      }
      // data:, blob:, the PDF viewer's own chrome-extension: pages never leave the browser.
      if (to.origin === origin || !/^(?:https?|wss?):$/.test(to.protocol)) return false;
      let verdict = verdicts.get(to.hostname);
      if (!verdict) verdicts.set(to.hostname, (verdict = localHost(to.hostname, own)));
      return verdict;
    };
    const hold = (session: string) => cdp.send("Target.setAutoAttach", { autoAttach: true, waitForDebuggerOnStart: true, flatten: true }, session);
    const guard = async (session: string) => {
      await cdp.send("Fetch.enable", { patterns: [{ urlPattern: "*", requestStage: "Request" }] }, session);
      await hold(session);
    };
    cdp.on((msg) => {
      const params = msg.params ?? {};
      if (msg.method === "Fetch.requestPaused" && typeof params.requestId === "string") {
        const requestId = params.requestId;
        refused(String((params.request as { url?: unknown } | undefined)?.url))
          .then((off) =>
            cdp.send(off ? "Fetch.failRequest" : "Fetch.continueRequest", off ? { requestId, errorReason: "BlockedByClient" } : { requestId }, msg.sessionId),
          )
          .catch(() => undefined);
      } else if (msg.method === "Target.attachedToTarget" && typeof params.sessionId === "string") {
        const child = params.sessionId;
        // A dedicated worker has no Fetch domain of its own ("'Fetch.enable'
        // wasn't found"): its requests, and its own workers', are paused by
        // the Fetch of the page that started it (measured on Chrome 158 and
        // the box's Chromium). So it runs once its own workers are held too.
        // Any other child that could not be guarded is never let run.
        const worker = (params.targetInfo as { type?: unknown } | undefined)?.type === "worker";
        guard(child)
          .catch((error: unknown) => (worker ? hold(child) : Promise.reject(error)))
          .then(() => cdp.send("Runtime.runIfWaitingForDebugger", {}, child), () => undefined)
          .catch(() => undefined);
      }
    });
    await guard(sessionId);
    const loaded = cdp.event((msg) => msg.method === "Page.loadEventFired" && msg.sessionId === sessionId, LOAD_TIMEOUT_MS);
    const nav = (await cdp.send("Page.navigate", { url: `${origin}${req.path}` }, sessionId)) as { errorText?: unknown };
    if (nav.errorText) return null;
    if (!(await loaded)) return null;
    await new Promise((resolve) => setTimeout(resolve, SETTLE_MS));
    // Where the page landed must still be one the desktop frames, and show
    // what was asked for: a session that did not take ends on /login, and a
    // redirect to another app or file is no picture of this frame either.
    const history = (await cdp.send("Page.getNavigationHistory", {}, sessionId)) as { currentIndex?: number; entries?: { url?: string }[] };
    const landed = desktopFramePath(history.entries?.[history.currentIndex ?? -1]?.url ?? "", origin);
    if (!landed || frameResource(landed) !== frameResource(req.path)) return null;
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
