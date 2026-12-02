/**
 * `/apps/<id>/…` — a project's own server, reached through the box.
 *
 * WHY
 *
 * An app the coding agent builds with a server of its own (a Next.js app on
 * :4230, a game engine) used to be opened by sending the browser to
 * `location.hostname:4230`. That works on the LAN and nowhere else: through
 * a Cloudflare quick tunnel only the box's port 80 exists, the hostname
 * changes every time the tunnel restarts, and a link that named either was
 * dead the next morning (the owner's report, 2026-09-05). The fix is to put
 * no host in any link: the box serves the app under a path of its own
 * origin, so `/apps/tinder-clone/` is right on the LAN, over mDNS, through
 * any tunnel, and after every reset.
 *
 * WHICH PORT, AND WHOSE
 *
 * A project's clawbox.json declares its `port` (src/lib/clawbox-manifest.ts);
 * `registerServerApp` copies it — with the project folder — into the app's
 * data/webapps/<id>/meta.json, and ONLY a registered app is proxied. The
 * manifest alone is not enough, because the proxy forwards requests that
 * carry no cookie (see below) and a manifest is a file a run or an imported
 * repository can write: one naming port 2375 would have put the Docker API
 * on the tunnel. So every registration and every proxied request checks
 * that the port's LISTENER is the project's own — a process of this user
 * whose working directory is inside the project folder (`ss -ltnp`, then
 * /proc/<pid>/cwd; a listener of another user shows no pid and is refused
 * outright). Verdicts are cached briefly. production-server.js mirrors the
 * same read for the app's websockets.
 *
 * WHAT PROTECTS THE DESKTOP
 *
 * The app is code the agent wrote, and here it is served from the DESKTOP'S
 * origin. Framed without a sandbox it would run with the owner's session
 * and reach every owner-only route; the iframe sandbox that boxes a one-file
 * webapp does not fit, because a sandboxed frame's navigation carries no
 * cookies and the document itself must be authenticated. So the containment
 * is the response's own `Content-Security-Policy: sandbox …` (no
 * allow-same-origin) on EVERY proxied response: the document gets an opaque
 * origin, its fetches carry no cookie, and the desktop's cookie is out of
 * its reach. Its own requests back to `/apps/<id>/…` — assets, its API —
 * carry the app token instead: the signed-in document is sent on to
 * `/apps/<id>/~s/<token>/…` (scripts/app-proxy-token.js, rewriteAppBase
 * below), and the middleware refuses an app request that brings neither the
 * token nor a session. A page the document navigates to ITSELF carries the
 * token too; one whose token has run out is opened again by the desktop with
 * its cookie (src/lib/app-window.ts).
 *
 * THE BASE PATH
 *
 * The path reaches the app unchanged: `/apps/<id>/api/x` is what the
 * upstream sees, so an app built for this serves under that base path
 * (Next.js `basePath`, Vite `base`, an Express `app.use("/apps/<id>")`) and
 * its absolute asset URLs keep working. A manifest may say
 * `stripBasePath: true` for an app that serves at `/` with relative links.
 */
import fs from "fs";
import path from "@/lib/runtime-path";
import { runChild } from "@/lib/child-run";
import { clearAppStartFailure } from "@/lib/app-start-failure";
import { APP_ID_RE, projectPath, webappPath, writeWebappIndex } from "@/lib/code-projects";
import { get as configGet } from "@/lib/config-store";
import { isInside } from "@/lib/file-guard";
import { PROJECT_FOLDER_CONFIG_KEY, projectFolderFrom } from "@/lib/project-folder";
import { appProxyPath, type ClawboxManifest, isProxyablePort } from "@/lib/clawbox-manifest";
import { pushPendingAction } from "@/lib/pending-actions";
import { registerWebappInPreferences } from "@/lib/webapp-registry";

export const APP_PROXY_PREFIX = "/apps/";

/** The sandbox every proxied response is served under — everything but allow-same-origin. */
export const APP_PROXY_CSP = "sandbox allow-scripts allow-forms allow-popups allow-popups-to-escape-sandbox allow-modals allow-downloads allow-pointer-lock allow-orientation-lock";

/**
 * The content types a proxied response may be read cross-origin as — and the
 * whole of the CORS answer's blast radius.
 *
 * A `Content-Security-Policy: sandbox` document has the opaque origin `null`,
 * and a module script or a `crossorigin` stylesheet — everything a Vite build
 * emits — is fetched WITH CORS. Answering that is what makes the window render
 * instead of showing an empty `#root`. But `Origin: null` is not proof of
 * anything: ANY page on the internet can put a sandboxed iframe on screen and
 * fetch this box from it with the same header, and over plain HTTP there is no
 * second signal to tell the two apart — Chrome sends `Sec-Fetch-*` only to
 * secure contexts, and a document with an opaque origin has no referrer to
 * send (measured on the box, 2026-09-06: neither header arrives).
 *
 * So the answer is scoped to what actually needs it. These are CODE — the
 * bytes the app hands to everyone who opens it — and they carry no
 * per-request data. An app's own JSON, HTML or plain-text responses get no
 * CORS header and stay unreadable to another origin, which is where a notes
 * app's notes live.
 *
 * The one exception is the app's OWN API, `/apps/<id>/api/…`.
 * Every app with a server calls it from its own document, and under the
 * sandbox that document's fetch is a CORS request the app's server never
 * answers — so every such app was a page that loads and then does nothing
 * ("blocked by CORS policy" in a console nobody reads). For that tree, and
 * that tree only, the proxy answers the opaque origin for any content type,
 * still without credentials. What that costs: a sandboxed frame some other
 * page puts on screen can read the API of an app on this box if it can
 * reach the box at all — which, for a box on a LAN, the browser's local
 * network access rules are what stand in the way of. A simple write (a
 * form-encoded or plain-text POST) was reachable that way before this, since
 * it needs no CORS; what is new is the read, and — through the preflight the
 * proxy answers for this tree — the writes a form cannot send: a JSON body,
 * PUT, PATCH and DELETE. The listener check above keeps all of it to the
 * app's own process. The App Router's own fetches are the other exception —
 * on every path, which is wider than this tree: see NEXT_ROUTER_REQUEST_HEADERS
 * for what that opens and why it is taken.
 */
const CORS_READABLE_TYPES = [
  "text/css",
  "text/javascript",
  "application/javascript",
  "application/x-javascript",
  "application/ecmascript",
  "text/ecmascript",
  "application/wasm",
  "font/",
  "application/font-",
  "application/vnd.ms-fontobject",
  "image/svg+xml",
];

/**
 * The `Access-Control-Allow-Origin` a proxied response needs, or null when it
 * needs none.
 *
 * The proxy imposes the opaque origin, so the proxy answers for it — and only
 * for it, and only for the asset types above: `null` is echoed back, any other
 * origin gets nothing, and an app that sets its own policy keeps it. Never
 * with `Access-Control-Allow-Credentials`: the cookie is stripped on the way
 * in (a document here could not use one anyway), and answering an origin WITH
 * credentials is the hole this is not.
 */
export function appProxyAllowOrigin(
  requestOrigin: string | null,
  upstreamAllowOrigin: string | null,
  contentType: string | null,
  /** Is this the app's own `/api` tree (see isAppApiPath) or an App Router fetch (isNextRouterRequest)? Answered whatever its type. */
  anyType = false,
): string | null {
  if (upstreamAllowOrigin) return null;
  if (requestOrigin !== "null") return null;
  if (anyType) return "null";
  const type = (contentType ?? "").split(";")[0].trim().toLowerCase();
  if (!type) return null;
  return CORS_READABLE_TYPES.some((allowed) => (allowed.endsWith("/") || allowed.endsWith("-") ? type.startsWith(allowed) : type === allowed))
    ? "null"
    : null;
}

/** Is `rest` (the path below `/apps/<id>`) the app's own API tree? */
export function isAppApiPath(rest: string): boolean {
  const lower = rest.toLowerCase();
  return lower === "/api" || lower.startsWith("/api/");
}

/** The headers of an API answer a sandboxed document may read: what a media player needs for range requests, and what a paged list needs. */
export const APP_API_EXPOSED_HEADERS = "Content-Range, Content-Length, Accept-Ranges, Content-Type, ETag, Last-Modified, Location, Link, X-Total-Count";

/**
 * The app's own `Access-Control-Expose-Headers` with APP_API_EXPOSED_HEADERS
 * added: its entries kept, ours appended where missing (names compare
 * case-insensitively), a `*` left as it is since it already exposes them all.
 */
export function mergeExposedHeaders(existing: string | null): string {
  const have = (existing ?? "").split(",").map((h) => h.trim()).filter(Boolean);
  if (have.includes("*")) return have.join(", ");
  const seen = new Set(have.map((h) => h.toLowerCase()));
  for (const h of APP_API_EXPOSED_HEADERS.split(",").map((x) => x.trim())) {
    if (!seen.has(h.toLowerCase())) have.push(h);
  }
  return have.join(", ");
}
/** The methods and headers a preflight for the app's API is answered with. */
export const APP_API_PREFLIGHT_METHODS = "GET, HEAD, POST, PUT, PATCH, DELETE, OPTIONS";
export const APP_API_PREFLIGHT_MAX_AGE_S = 600;

/**
 * The request headers only Next.js's App Router sends: `RSC` on the fetch
 * that IS a client-side navigation (and its prefetches), `Next-Action` on a
 * server action. They are not CORS-safelisted, so from the sandboxed document
 * every such fetch preflights — and a preflight for a page path went to the
 * app, which never answers one. The fetch failed, Next fell back to a full
 * page load, and that navigation, made by the frame itself, carried no
 * cookie: clicking any link in a Next app's window showed the box's login.
 *
 * So the proxy answers the App Router the way it answers the app's `/api`
 * tree: the preflight, and `null` on the answer, without credentials — but
 * on any path, because a navigation can go to any page. That is WIDER than
 * the API grant (see appProxyAllowOrigin): a page's RSC payload carries what
 * its HTML carries, and any opaque origin that can reach the box — another
 * app's window, or a sandboxed frame some other site puts on screen — can
 * send these headers, read that payload and call a server action — given
 * the window's app token, which only that window's own pages hold (step 2b
 * of src/proxy.ts refuses the request without it). Taken anyway: apps on the
 * box already reach each other's ports directly (one user runs them all).
 * Without the grant a Next app's every <Link> is a full page load
 * and no server action can run in the window. A plain page load sends none
 * of these headers and its HTML stays unreadable as before.
 */
export const NEXT_ROUTER_REQUEST_HEADERS = ["rsc", "next-action", "next-router-state-tree"] as const;
/** What a preflight for the App Router is answered with: navigations and prefetches are GETs, server actions POSTs. */
export const NEXT_ROUTER_PREFLIGHT_METHODS = "GET, HEAD, POST, OPTIONS";

/** Is this one of the App Router's own fetches (a navigation, a prefetch, a server action)? */
export function isNextRouterRequest(headers: Headers): boolean {
  return NEXT_ROUTER_REQUEST_HEADERS.some((name) => headers.has(name));
}

/** Does this preflight ask for the App Router's headers? */
export function isNextRouterPreflight(headers: Headers): boolean {
  const asked = (headers.get("access-control-request-headers") ?? "").split(",").map((h) => h.trim().toLowerCase());
  return NEXT_ROUTER_REQUEST_HEADERS.some((name) => asked.includes(name));
}

/**
 * The `Access-Control-Expose-Headers` an App Router answer goes out with: the
 * app's own entries kept and `*` added. The router reads its own headers off
 * the answer (`Vary`, `x-nextjs-postponed`, `x-action-redirect`, `x-action-
 * revalidated`, …) and a CORS answer exposes none of them by default. `*` is
 * honoured because these requests never carry credentials.
 */
export function exposeAllHeaders(existing: string | null): string {
  const have = (existing ?? "").split(",").map((h) => h.trim()).filter(Boolean);
  if (!have.includes("*")) have.push("*");
  return have.join(", ");
}

/**
 * The `Origin` a request reaches the app with.
 *
 * Next.js refuses a server action whose Origin is not the host it was
 * forwarded for — its CSRF guard — and the sandbox makes every action the
 * app's own document sends say `Origin: null`, so no server action could run
 * in the window at all ("Invalid Server Actions request"). What that guard
 * protects is the credentials a browser attaches by itself, and this hop
 * carries none: the proxy strips every cookie before the app sees a request.
 * So on a server action (`Next-Action`) `null` becomes the origin the
 * browser is on; every other request keeps the Origin it came with.
 */
export function appUpstreamOrigin(requestOrigin: string | null, headers: Headers, forwardedHost: string, protocol: string): string | null {
  if (requestOrigin !== "null" || !headers.has("next-action")) return requestOrigin;
  return `${protocol}://${forwardedHost}`;
}

// ── The owner's proof in a window's addresses ───────────────────────────────
//
// A window's document lives at `/apps/<id>/~s/<token>/…` (the app token,
// scripts/app-proxy-token.js), and every request it makes must stay under
// that path: the sandbox leaves it no cookie, and the middleware refuses an
// app request that brings neither. Relative URLs resolve there by
// themselves; an app built for its base path also writes `/apps/<id>/…`
// absolutely (Next.js `basePath`, Vite `base`), and the proxy rewrites those
// references in the app's text answers — HTML, scripts, styles, JSON, the
// RSC payload — and its headers (`Location`, `Link`). The app never sees the
// token: the proxy strips it on the way in.

/** The text types a window's answer is rewritten in: UTF-8 (or unlabelled) text, scripts, JSON and XML. */
export function isAppRewritableType(contentType: string | null): boolean {
  if (!contentType) return false;
  const [rawType, ...params] = contentType.split(";");
  const type = rawType.trim().toLowerCase();
  const charset = params.map((p) => p.trim().toLowerCase()).find((p) => p.startsWith("charset="))?.slice("charset=".length).replace(/"/g, "");
  if (charset && charset !== "utf-8" && charset !== "utf8" && charset !== "us-ascii") return false;
  return type.startsWith("text/")
    || type.endsWith("+json")
    || type.endsWith("+xml")
    || ["application/javascript", "application/x-javascript", "application/ecmascript", "application/json", "application/xml"].includes(type);
}

/** `/apps/<id>` as a whole path segment, not already followed by a token. */
function appBasePattern(appId: string): RegExp {
  return new RegExp(`/apps/${appId}(?![\\w.-]|/~s/)`, "g");
}

/** Every `/apps/<id>` reference in `text` → `/apps/<id>/~s/<token>`. */
export function rewriteAppBase(text: string, appId: string, token: string): string {
  const to = `/apps/${appId}/~s/${token}`;
  return text.replace(appBasePattern(appId), () => to);
}

/**
 * rewriteAppBase over a streamed body, chunk by chunk: an event stream or a
 * streamed page keeps streaming. Only a tail that may be the start of a
 * reference — or a reference whose next characters have not arrived — is held
 * back for the next chunk.
 */
export function rewriteAppBaseStream(body: ReadableStream<Uint8Array>, appId: string, token: string): ReadableStream<Uint8Array> {
  const from = `/apps/${appId}`;
  const span = from.length + "/~s/".length;
  const decoder = new TextDecoder("utf-8", { ignoreBOM: true });
  const encoder = new TextEncoder();
  let carry = "";
  return body.pipeThrough(new TransformStream<Uint8Array, Uint8Array>({
    transform(chunk, controller) {
      const text = carry + decoder.decode(chunk, { stream: true });
      let hold = text.length;
      for (let j = Math.max(0, text.length - from.length + 1); j < text.length; j++) {
        if (from.startsWith(text.slice(j))) { hold = j; break; }
      }
      while (hold > 0) {
        const at = text.lastIndexOf(from, hold - 1);
        if (at === -1 || at + span <= hold) break;
        hold = at;
      }
      carry = text.slice(hold);
      if (hold > 0) controller.enqueue(encoder.encode(rewriteAppBase(text.slice(0, hold), appId, token)));
    },
    flush(controller) {
      const text = carry + decoder.decode();
      if (text) controller.enqueue(encoder.encode(rewriteAppBase(text, appId, token)));
    },
  }));
}

/** How long a listener verdict is trusted: an "owned" one for this long, a refusal for a fraction of it, so a server just started is picked up on the next try. */
export const LISTENER_CHECK_TTL_MS = 30_000;
export const LISTENER_REFUSAL_TTL_MS = 3_000;

export interface AppProxyTarget {
  id: string;
  port: number;
  stripBasePath: boolean;
  /** The project folder the listener must run from. */
  directory: string;
}

export type ListenerVerdict = "owned" | "not_listening" | "not_owned" | "unverifiable";

export type AppProxyResolution =
  | { ok: true; target: AppProxyTarget }
  | { ok: false; reason: "unregistered" | ListenerVerdict; detail: string };

/** `/apps/<id>/rest` → the id and the rest, or null when the path is not one of ours. */
export function parseAppProxyPath(pathname: string): { id: string; rest: string } | null {
  if (!pathname.startsWith(APP_PROXY_PREFIX)) return null;
  const after = pathname.slice(APP_PROXY_PREFIX.length);
  const slash = after.indexOf("/");
  const id = slash === -1 ? after : after.slice(0, slash);
  if (!id || !APP_ID_RE.test(id)) return null;
  return { id, rest: slash === -1 ? "" : after.slice(slash) };
}

/** Is this request for a document (a navigation), as opposed to an asset or an API call the document makes? */
export function isDocumentRequest(headers: Headers): boolean {
  const dest = headers.get("sec-fetch-dest");
  if (dest) return dest === "document" || dest === "iframe" || dest === "frame" || dest === "embed" || dest === "object";
  // No fetch metadata (an older browser, curl): a navigation asks for HTML.
  const accept = headers.get("accept") ?? "";
  return accept.includes("text/html");
}

interface StoredMeta {
  name?: unknown;
  color?: unknown;
  icon?: unknown;
  port?: unknown;
  stripBasePath?: unknown;
  directory?: unknown;
  /** The owner's opt-out from the boot pass; written by hand, kept on rewrite. */
  autoStart?: unknown;
}

async function readMeta(id: string): Promise<StoredMeta | null> {
  try {
    const text = await fs.promises.readFile(path.join(webappPath(id), "meta.json"), "utf-8");
    const parsed: unknown = JSON.parse(text);
    return parsed && typeof parsed === "object" ? (parsed as StoredMeta) : null;
  } catch {
    return null;
  }
}

/**
 * The owner's project folder's config key: the same key coding-agent.ts's
 * CODING_AGENT_DIR_CONFIG_KEY names (pinned by the test), from
 * src/lib/project-folder.ts rather than coding-agent.ts, which imports THIS
 * module for the settle-time registration.
 */
export { PROJECT_FOLDER_CONFIG_KEY };

/**
 * The folder an app id names when its registration predates the `directory`
 * field: `<project folder>/<id>` — the owner's folder, else the ~/Projects
 * default, as every reader resolves it — or the code project of that id.
 * Null when neither is a folder.
 */
export async function projectFolderFor(id: string): Promise<string | null> {
  if (!APP_ID_RE.test(id)) return null;
  const root = projectFolderFrom(await configGet(PROJECT_FOLDER_CONFIG_KEY));
  const candidates = [path.join(root, id), projectPath(id)];
  for (const dir of candidates) {
    const stat = await fs.promises.stat(dir).catch(() => null);
    if (stat?.isDirectory()) return dir;
  }
  return null;
}

// ── Whose listener is it ─────────────────────────────────────────────────────

const verdicts = new Map<string, { verdict: ListenerVerdict; at: number }>();

/** For the tests: forget every cached verdict. */
export function _resetListenerCacheForTests(): void {
  verdicts.clear();
}

/**
 * Does a process of THIS user, running from inside `directory`, listen on
 * `port`? `ss -ltnp` names the pid of a listener the caller may see — its
 * own processes, which is what a run's server is — and nothing for another
 * user's, which is how the box's own port 80 and a root daemon are refused.
 */
export async function listenerOwnedBy(port: number, directory: string, opts: { fresh?: boolean } = {}): Promise<ListenerVerdict> {
  const key = `${port}:${directory}`;
  const cached = verdicts.get(key);
  const now = Date.now();
  // `fresh` is for the one caller that has just started the server itself and
  // is waiting for it (app-server-start.ts): a three-second-old "nothing is
  // listening" is the answer it is trying to get past.
  if (!opts.fresh && cached && now - cached.at < (cached.verdict === "owned" ? LISTENER_CHECK_TTL_MS : LISTENER_REFUSAL_TTL_MS)) return cached.verdict;
  const verdict = await checkListener(port, directory);
  verdicts.set(key, { verdict, at: now });
  return verdict;
}

/**
 * Forget what was learned about `port`, for every folder: its server has
 * just been stopped, and a cached "owned" would otherwise vouch for the port
 * for another 30 seconds — long enough for an uninstall and an install again
 * to register the app over a server that is gone.
 */
export function forgetListenerVerdict(port: number): void {
  for (const key of verdicts.keys()) {
    if (key.startsWith(`${port}:`)) verdicts.delete(key);
  }
}

/** Who listens on a port where 127.0.0.1 reaches it. */
export interface PortListeners {
  listening: boolean;
  /** The pids `ss` names: this user's listeners. Another user's listens with none. */
  pids: number[];
}

/** The listeners on `port`, from `ss -ltnp`; null when the listing failed. */
export async function portListeners(port: number): Promise<PortListeners | null> {
  const r = await runChild("ss", ["-H", "-l", "-t", "-n", "-p", `sport = :${port}`], {
    timeoutMs: 5_000,
    env: { PATH: process.env.PATH ?? "/usr/sbin:/usr/bin:/sbin:/bin", LANG: "C" },
  });
  if (r.code !== 0) return null;
  // Only a row the proxy can actually reach at 127.0.0.1 vouches for the
  // port: a project's listener bound to some other local address must not
  // authorise a different service answering on loopback.
  const reachable = r.stdout.split("\n").map((l) => l.trim()).filter((l) => l && isLoopbackListenRow(l));
  const pids = [...new Set([...reachable.join("\n").matchAll(/pid=(\d+)/g)].map((m) => Number(m[1])))];
  return { listening: reachable.length > 0, pids };
}

const DELETED_SUFFIX = " (deleted)";

/**
 * A process's working directory, and whether that folder has been removed
 * since. The kernel shows a removed one as `<path> (deleted)` — and that path,
 * suffix stripped, may well be inside a folder made again under the same name
 * by now, which is exactly the folder it is NOT running from. The suffix alone
 * proves nothing (a folder may be called that); a link count of 0 does. Null
 * when it cannot be read: another user's process, or one that has gone.
 */
export async function processCwd(pid: number): Promise<{ path: string; deleted: boolean } | null> {
  const link = await fs.promises.readlink(`/proc/${pid}/cwd`).catch(() => null);
  if (!link) return null;
  if (!link.endsWith(DELETED_SUFFIX)) return { path: link, deleted: false };
  const stat = await fs.promises.stat(`/proc/${pid}/cwd`).catch(() => null);
  if (!stat) return null;
  return stat.nlink === 0 ? { path: link.slice(0, -DELETED_SUFFIX.length), deleted: true } : { path: link, deleted: false };
}

async function checkListener(port: number, directory: string): Promise<ListenerVerdict> {
  if (!isProxyablePort(port)) return "not_owned";
  const found = await portListeners(port);
  if (!found) return "unverifiable";
  if (!found.listening) return "not_listening";
  if (found.pids.length === 0) return "not_owned";
  const real = await fs.promises.realpath(directory).catch(() => directory);
  for (const pid of found.pids) {
    const cwd = await processCwd(pid);
    if (cwd && !cwd.deleted && isInside(cwd.path, real)) return "owned";
  }
  return "not_owned";
}

/** Is this `ss -H -ltn` row bound where 127.0.0.1 reaches it — loopback or every address? */
export function isLoopbackListenRow(row: string): boolean {
  // State Recv-Q Send-Q Local:Port Peer:Port [Process]
  const local = row.split(/\s+/)[3] ?? "";
  const host = local.slice(0, local.lastIndexOf(":"));
  return host === "127.0.0.1" || host === "0.0.0.0" || host === "*" || host === "[::]" || host === "::" || host === "[::1]" || host === "::ffff:127.0.0.1" || host === "[::ffff:127.0.0.1]";
}

/** The sentence for a listener verdict, for the owner. */
export function listenerRefusal(verdict: Exclude<ListenerVerdict, "owned">, port: number): string {
  switch (verdict) {
    case "not_listening": return `Nothing is listening on port ${port}. Start the app in its project folder — its clawbox.json says how.`;
    case "not_owned": return `Port ${port} is not served by the project: the box proxies only a server started from inside the project folder, by this user.`;
    case "unverifiable": return `The box could not tell who is listening on port ${port} (the socket listing failed).`;
  }
}

/**
 * Where `/apps/<id>/` goes: a REGISTERED app (meta.json carries the port),
 * whose listener runs from its project folder right now.
 */
export async function resolveAppProxyTarget(id: string): Promise<AppProxyResolution> {
  if (!APP_ID_RE.test(id)) return { ok: false, reason: "unregistered", detail: "No app is served under this name." };
  const meta = await readMeta(id);
  if (!meta || !isProxyablePort(meta.port)) {
    return { ok: false, reason: "unregistered", detail: "No app is served under this name. A project declares its server's port in clawbox.json and is put on the desktop from the Coding Agent." };
  }
  const directory = typeof meta.directory === "string" && path.isAbsolute(meta.directory) ? meta.directory : await projectFolderFor(id);
  if (!directory) return { ok: false, reason: "not_owned", detail: listenerRefusal("not_owned", meta.port) };
  const verdict = await listenerOwnedBy(meta.port, directory);
  if (verdict !== "owned") return { ok: false, reason: verdict, detail: listenerRefusal(verdict, meta.port) };
  return { ok: true, target: { id, port: meta.port, stripBasePath: meta.stripBasePath === true, directory } };
}

/**
 * The port and the folder an app's registration names, when it is a server
 * app; null for a one-file webapp, an unregistered id, or a meta.json that
 * cannot be read. The folder is null when the registration predates the
 * `directory` field and no folder answers to the id any more.
 */
export async function registeredServer(id: string): Promise<{ port: number; directory: string | null } | null> {
  if (!APP_ID_RE.test(id)) return null;
  const meta = await readMeta(id);
  if (!meta || !isProxyablePort(meta.port)) return null;
  const directory = typeof meta.directory === "string" && path.isAbsolute(meta.directory) ? meta.directory : await projectFolderFor(id);
  return { port: meta.port, directory };
}

/** The one-file stub the webapp route still serves for the id: it sends the frame to the proxied path. */
export function serverAppStubHtml(name: string, id: string): string {
  const safeName = name.replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", "\"": "&quot;", "'": "&#39;" }[c] as string));
  return `<!doctype html><html><head><meta charset="utf-8"><title>${safeName}</title><style>body{background:#1a1a2e;color:#e0e0e0;font-family:system-ui,sans-serif;display:grid;place-items:center;height:100vh;margin:0}a{color:#f97316}</style></head><body><p>Opening ${safeName}… <a href="${appProxyPath(id)}" target="_top">Open</a></p><script>location.replace(${JSON.stringify(appProxyPath(id))});</script></body></html>`;
}

export type RegisterOutcome = { ok: true } | { ok: false; reason: Exclude<ListenerVerdict, "owned"> | "failed"; detail: string };

/** The folder an id's registration names, when it names one that is still a folder on disk; null otherwise. */
async function registeredFolder(id: string): Promise<string | null> {
  const meta = await readMeta(id);
  if (typeof meta?.directory !== "string" || !path.isAbsolute(meta.directory)) return null;
  const folder = path.resolve(meta.directory);
  const stat = await fs.promises.stat(folder).catch(() => null);
  return stat?.isDirectory() ? folder : null;
}

/**
 * Put a project with a server on the desktop: its icon opens
 * `/apps/<id>/`, and the port and the folder land in meta.json for the
 * proxy to read — AFTER the listener has been found to be the project's
 * own. Never throws.
 */
export async function registerServerApp(input: { id: string; directory: string; manifest: ClawboxManifest }): Promise<RegisterOutcome> {
  const { id, directory, manifest } = input;
  if (!APP_ID_RE.test(id) || !manifest.port) return { ok: false, reason: "failed", detail: "The manifest names no port." };
  // The id is ANOTHER folder's, and that folder is still there: not this one's
  // to take. An app's id is its project folder's name, so a second folder of
  // the same name anywhere under the owner's projects (a clone made to try
  // something) answers to the same id — and with the installed app's server
  // down for a moment, a run in the clone found the port free, started the
  // clone's server on it and rewrote the registration to the clone's folder:
  // the desktop's Calculator was a benchmark copy for eight minutes
  // (2026-11-10). Said BEFORE the listener is looked at, and as `failed`, so
  // `registerOrStartServerApp` neither stops the app's own server nor starts
  // this folder's on its port. A registration whose folder is gone (moved,
  // renamed, removed by hand) is taken over as before.
  const held = await registeredFolder(id);
  if (held && held !== path.resolve(directory)) {
    return { ok: false, reason: "failed", detail: `"${id}" on the desktop is the app in ${held}. This folder has the same name and is not put in its place: rename it, or remove that app first.` };
  }
  // Asked afresh: a registration is rare, and a verdict cached for the proxy
  // can be up to 30 seconds old — older than the server it vouches for, when
  // the app was removed and installed again in between.
  const verdict = await listenerOwnedBy(manifest.port, directory, { fresh: true });
  if (verdict !== "owned") return { ok: false, reason: verdict, detail: listenerRefusal(verdict, manifest.port) };
  try {
    const existing = await readMeta(id);
    await writeWebappIndex(id, serverAppStubHtml(manifest.name, id));
    await fs.promises.writeFile(
      path.join(webappPath(id), "meta.json"),
      JSON.stringify({
        name: manifest.name,
        color: typeof existing?.color === "string" ? existing.color : "#f97316",
        icon: typeof existing?.icon === "string" ? existing.icon : "",
        port: manifest.port,
        directory: path.resolve(directory),
        ...(manifest.stripBasePath ? { stripBasePath: true } : {}),
        ...(manifest.launch === "window" ? { manifestLaunch: "window" } : {}),
        // Kept so the box can bring the app back after a reboot without
        // re-reading a clawbox.json the project may have deleted since — the
        // manifest ran, so its command is the one that works here. See
        // `restartServerAppsAtBoot` in app-server-start.ts.
        ...(manifest.start ? { start: manifest.start } : {}),
        // The owner's opt-out survives a re-registration: a start that runs
        // again rewrites this record, and dropping the flag would quietly put
        // the app back on the boot pass for ever.
        ...(existing?.autoStart === false ? { autoStart: false } : {}),
      }),
      "utf-8",
    );
    // Registered, and its server answers, however it came up: a start that
    // failed before has nothing left to say in its window.
    await clearAppStartFailure(id);
    await registerWebappInPreferences(id, manifest.name, {
      webappUrl: appProxyPath(id),
      manifestLaunch: manifest.launch,
      description: manifest.description ?? undefined,
    });
    await pushPendingAction({ type: "register_webapp", appId: id, name: manifest.name, color: "#f97316", url: appProxyPath(id), ...(manifest.launch === "window" ? { manifestLaunch: "window" } : {}) }).catch(() => undefined);
    return { ok: true };
  } catch (err) {
    const detail = err instanceof Error ? err.message : String(err);
    console.error(`[app-proxy] could not register ${id}: ${detail}`);
    return { ok: false, reason: "failed", detail: `Registering the app failed: ${detail}`.slice(0, 300) };
  }
}
