import { NextRequest, NextResponse } from "next/server";
import {
  APP_API_PREFLIGHT_MAX_AGE_S,
  APP_API_PREFLIGHT_METHODS,
  APP_PROXY_CSP,
  NEXT_ROUTER_PREFLIGHT_METHODS,
  appProxyAllowOrigin,
  appUpstreamOrigin,
  exposeAllHeaders,
  isAppApiPath,
  isDocumentRequest,
  isNavigationRequest,
  isNextRouterPreflight,
  isNextRouterRequest,
  isAppRewritableType,
  isFlightType,
  mergeExposedHeaders,
  resolveAppProxyTarget,
  rewriteAppHeader,
  rewriteAppBaseStream,
  rewriteFlightStream,
  rewriteInlineFlightStream,
  type AppProxyResolution,
} from "@/lib/app-proxy";
import { bodyIsCut, CUT_BODY_MESSAGE, uncutBody } from "@/lib/cut-body";
import { appStartFailureHtml, appStartFailureText, readAppStartFailure } from "@/lib/app-start-failure";
import { cookieClaims, hasOwnerSession, personSession } from "@/lib/owner-session";
import { APP_PROXY_NEXT_URL_HEADER } from "@/lib/app-window";
import { getSessionGeneration, getSessionSigningSecret, getSystemUsername } from "@/lib/auth";
import { get as configGet } from "@/lib/config-store";
import { PAIRED_DEVICES_CONFIG_KEY, USERS_CONFIG_KEY, pairedDeviceIds, parseUserRegistry, registryVersions } from "@/lib/session-identity";
import { APP_TOKEN_MARK, mintAppToken, splitAppTokenPath, verifyAppToken } from "../../../../../scripts/app-proxy-token.js";
import { frameCaptureGuestTransform } from "@/lib/screenshot/frame-capture-guest";

export const dynamic = "force-dynamic";

/**
 * `/apps/<id>/…` → `http://127.0.0.1:<port>/apps/<id>/…` — a registered
 * project's own server, reached on the box's origin so its link works from
 * any host the desktop is viewed from (see src/lib/app-proxy.ts for the why,
 * the listener check and the containment). Every method; the body streamed
 * both ways; redirects handed back to the browser rather than followed on
 * its behalf; the sandbox on every response — and, for the app's own `/api`
 * tree and the Next.js App Router's own fetches, the CORS answer that
 * sandbox makes necessary.
 */

/** Hop-by-hop headers, never forwarded in either direction. */
const HOP_BY_HOP = new Set(["connection", "keep-alive", "proxy-authenticate", "proxy-authorization", "te", "trailer", "transfer-encoding", "upgrade", "host"]);
/**
 * The encodings Node's fetch unwraps for us before `upstream.body` is read.
 *
 * This is the other half of the blank window. `fetch` decompresses a response
 * it understands, so the bytes we relay are PLAIN — and forwarding the
 * `content-encoding` that came with them tells the browser to gunzip text
 * that is already text: ERR_CONTENT_DECODING_FAILED, an asset that never
 * arrives, and an empty `#root` with nothing on screen to say why. The
 * request below asks the app for `identity` (this hop is loopback, so
 * compressing it buys nothing), and anything that answers with an encoding
 * regardless has that header dropped alongside its now-wrong content-length.
 * An encoding NOT on this list was not touched by fetch and is passed
 * through with its header intact.
 */
const DECODED_BY_FETCH = new Set(["gzip", "deflate", "br", "zstd", "x-gzip"]);
/** How long the app has to ANSWER — its headers. The body streams for as long as it likes (a download, an event stream); only the client going away ends it. */
const HEADERS_TIMEOUT_MS = 120_000;
/** How far into a `multipart/byteranges` answer its first part's headers are looked for (byterangesType). */
const PART_HEADERS_MAX = 16 * 1024;

/**
 * The type a `multipart/byteranges` answer holds ranges of — its first part's
 * Content-Type, the selected representation's, which every part shares —
 * read off the front of its body; null when that part's headers do not come
 * within PART_HEADERS_MAX bytes, or name none. The answer is handed back with
 * its body whole, as it came.
 */
async function byterangesType(res: Response): Promise<{ type: string | null; res: Response }> {
  const boundary = /;\s*boundary=(?:"([^"]+)"|([^\s;]+))/i.exec(res.headers.get("content-type") ?? "");
  if (!res.body || !boundary) return { type: null, res };
  const delimiter = `--${boundary[1] ?? boundary[2]}`;
  const reader = res.body.getReader();
  const read: Uint8Array[] = [];
  let text = "";
  let type: string | null = null;
  for (;;) {
    const at = text.indexOf(delimiter);
    if (at !== -1) {
      // The delimiter's line, then the part's header lines up to the blank one: only whole lines.
      const lines = text.slice(at).split("\n").slice(1, -1).map((line) => line.replace(/\r$/, ""));
      const end = lines.indexOf("");
      if (end !== -1) {
        type = lines.slice(0, end).map((line) => /^content-type:[ \t]*(.*)$/i.exec(line)?.[1].trim()).find((t) => t) ?? null;
        break;
      }
    }
    if (text.length > PART_HEADERS_MAX) break;
    const { done, value } = await reader.read();
    if (done) break;
    read.push(value);
    text += Buffer.from(value).toString("latin1");
  }
  const body = new ReadableStream<Uint8Array>({
    async pull(controller) {
      const next = read.shift() ?? (await reader.read()).value;
      if (next) controller.enqueue(next);
      else controller.close();
    },
    cancel: (reason) => reader.cancel(reason),
  });
  return { type, res: new Response(body, { status: res.status, statusText: res.statusText, headers: res.headers }) };
}

function plain(text: string, status: number): NextResponse {
  return new NextResponse(text, { status, headers: { "content-type": "text/plain; charset=utf-8", "content-security-policy": APP_PROXY_CSP } });
}

/**
 * A window loading the app's page — a document the middleware let through
 * only with a session (the caller checks it is the OWNER's) — as opposed to
 * one of the app's own fetches, which reach this route with the app token and
 * no session (src/proxy.ts, step 2b): those, and anything from the sandbox's opaque
 * origin, never get the page, whose lines are the app's own output.
 */
function ownerWindow(request: NextRequest): boolean {
  const method = request.method.toUpperCase();
  if (method !== "GET" && method !== "HEAD") return false;
  if (isNextRouterRequest(request.headers) || request.headers.get("origin") === "null") return false;
  return isDocumentRequest(request.headers);
}

/**
 * An app the proxy cannot reach. When its last start failed (it was never
 * registered, or it is registered and nothing listens), the answer says so as
 * a 503: the owner's window gets a page with what failed and the end of what
 * it printed (src/lib/app-start-failure.ts), anything else one sentence that
 * names nothing of it. That
 * used to be the 404 "No app is served under this name" for every window,
 * reopen and App Router fetch of a Store app whose own build failed
 * (TASK-2323). Otherwise the listener's own refusal, as before.
 */
async function unreachable(request: NextRequest, id: string, resolved: Exclude<AppProxyResolution, { ok: true }>): Promise<Response> {
  if (resolved.reason === "unregistered" || resolved.reason === "not_listening") {
    const failure = await readAppStartFailure(id);
    if (failure) {
      // The page is the app's own output: the owner's alone. A signed-in
      // user of the box who is not the owner gets the sentence.
      if (!ownerWindow(request) || !(await hasOwnerSession(request))) return plain(appStartFailureText(failure), 503);
      const html = await appStartFailureHtml(failure);
      return new NextResponse(request.method.toUpperCase() === "HEAD" ? null : html, {
        status: 503,
        headers: { "content-type": "text/html; charset=utf-8", "content-security-policy": APP_PROXY_CSP, "cache-control": "no-store" },
      });
    }
  }
  return plain(resolved.detail, resolved.reason === "unregistered" ? 404 : 502);
}

/** The app token in this request's path, when it is a valid one for app `id` (scripts/app-proxy-token.js). */
async function validAppToken(token: string, id: string): Promise<boolean> {
  const owner = getSystemUsername();
  return verifyAppToken(token, {
    secret: await getSessionSigningSecret(),
    appId: id,
    sessionGen: await getSessionGeneration(),
    owner,
    users: registryVersions(parseUserRegistry(await configGet(USERS_CONFIG_KEY), owner)),
    devices: pairedDeviceIds(await configGet(PAIRED_DEVICES_CONFIG_KEY)),
  }) !== null;
}

/**
 * A signed-in person's window opening the app (the desktop's navigation,
 * which carries the cookie): sent on to the same address under a fresh app
 * token, which is what the window's own requests will carry. Null for
 * anything else.
 */
async function sendToTokenedWindow(request: NextRequest, id: string, rest: string): Promise<Response | null> {
  // An id the token rule refuses (`/apps/my.app`) would come back from the redirect untokened and redirect again.
  if (splitAppTokenPath(`/apps/${id}/${APP_TOKEN_MARK}/`)?.id !== id) return null;
  if (!ownerWindow(request) || !(await personSession(request))) return null;
  // One read of the generation, for the cookie's check and the token's
  // claim: a password change between two reads would sign a token for the
  // new generation from a cookie only the old one accepted.
  const sessionGen = await getSessionGeneration();
  const claims = await cookieClaims(request, sessionGen);
  if (!claims) return null;
  const token = mintAppToken({ secret: await getSessionSigningSecret(), appId: id, sessionGen, claims });
  return new NextResponse(null, {
    status: 302,
    headers: {
      location: `/apps/${id}/${APP_TOKEN_MARK}/${token}${rest || "/"}${request.nextUrl.search}`,
      "cache-control": "no-store",
      "referrer-policy": "no-referrer",
      "content-security-policy": APP_PROXY_CSP,
    },
  });
}

async function proxy(request: NextRequest, params: Promise<{ id: string; path?: string[] }>): Promise<Response> {
  const { id } = await params;
  const incoming = request.nextUrl;
  const prefix = `/apps/${id}`;
  // The app token, when the path carries one: checked, and never forwarded.
  const tokenPath = splitAppTokenPath(incoming.pathname);
  const appPath = tokenPath && tokenPath.id === id ? `${prefix}${tokenPath.rest}` : incoming.pathname;
  const token = tokenPath && tokenPath.id === id && (await validAppToken(tokenPath.token, id)) ? tokenPath.token : null;
  if (!token) {
    const reopened = await sendToTokenedWindow(request, id, appPath.slice(prefix.length));
    if (reopened) return reopened;
  }
  const resolved = await resolveAppProxyTarget(id);
  if (!resolved.ok) return unreachable(request, id, resolved);
  const { target } = resolved;
  const rest = appPath.slice(prefix.length) || "/";
  const upstreamPath = target.stripBasePath ? rest : appPath;
  const url = `http://127.0.0.1:${target.port}${upstreamPath}${incoming.search}`;
  const apiPath = isAppApiPath(rest);
  const routerFetch = isNextRouterRequest(request.headers);
  const requestOrigin = request.headers.get("origin");

  // A preflight from the app's own sandboxed document for its own API (see
  // appProxyAllowOrigin) or for one of the App Router's fetches — a
  // client-side navigation, a server action (NEXT_ROUTER_REQUEST_HEADERS):
  // answered here, so an app whose server never heard of OPTIONS still works
  // from inside the frame. Any other preflight goes to the app as before.
  const routerPreflight = !apiPath && isNextRouterPreflight(request.headers);
  if (request.method.toUpperCase() === "OPTIONS" && (apiPath || routerPreflight) && requestOrigin === "null" && request.headers.has("access-control-request-method")) {
    const headers = new Headers({
      "access-control-allow-origin": "null",
      "access-control-allow-methods": apiPath ? APP_API_PREFLIGHT_METHODS : NEXT_ROUTER_PREFLIGHT_METHODS,
      "access-control-allow-headers": request.headers.get("access-control-request-headers") || "Content-Type, Range, Accept, Authorization, X-Requested-With",
      "access-control-max-age": String(APP_API_PREFLIGHT_MAX_AGE_S),
      vary: "Origin",
      "content-security-policy": APP_PROXY_CSP,
    });
    return new NextResponse(null, { status: 204, headers });
  }

  const headers = new Headers();
  request.headers.forEach((value, key) => {
    if (HOP_BY_HOP.has(key)) return;
    // The owner's session never reaches the app: it is the desktop's, and a
    // document served here has an opaque origin that could not use one anyway.
    if (key === "cookie") return;
    // The App Router's Next-Url, which the box's Next.js deleted before this
    // handler ran: back under its own name (src/lib/app-window.ts).
    if (key === APP_PROXY_NEXT_URL_HEADER) {
      if (!request.headers.has("next-url")) headers.set("next-url", value);
      return;
    }
    headers.set(key, value);
  });
  headers.set("host", `127.0.0.1:${target.port}`);
  // Loopback: compressing this hop costs CPU and saves nothing, and an
  // uncompressed answer is one the relay below cannot mislabel.
  headers.set("accept-encoding", "identity");
  const forwardedHost = request.headers.get("host") ?? incoming.host;
  const forwardedProto = incoming.protocol.replace(":", "");
  headers.set("x-forwarded-host", forwardedHost);
  headers.set("x-forwarded-proto", forwardedProto);
  // The origin the browser is on: the only one an absolute URL gets the token on (rewriteAppBase).
  const boxOrigin = `${forwardedProto}://${forwardedHost}`;
  headers.set("x-forwarded-prefix", prefix);
  // A server action from the sandboxed document says `Origin: null`, which
  // Next.js refuses; see appUpstreamOrigin.
  const upstreamOrigin = appUpstreamOrigin(requestOrigin, request.headers, forwardedHost, forwardedProto);
  if (upstreamOrigin !== null) headers.set("origin", upstreamOrigin);

  const method = request.method.toUpperCase();
  const hasBody = method !== "GET" && method !== "HEAD";
  if (hasBody && bodyIsCut(request)) return plain(CUT_BODY_MESSAGE, 413);
  // One controller, two reasons to abort: the app not answering in time
  // (cleared the moment its headers arrive — the body is never cut for
  // being long), and the client going away (kept for the body's lifetime).
  const control = new AbortController();
  const headersTimer = () => setTimeout(() => control.abort(new Error("headers timeout")), HEADERS_TIMEOUT_MS);
  let timer = headersTimer();
  const onClientAbort = () => control.abort(new Error("client went away"));
  request.signal?.addEventListener("abort", onClientAbort, { once: true });
  let upstream: Response;
  const send = () => fetch(url, {
    method,
    headers,
    body: hasBody ? uncutBody(request) : undefined,
    // A streamed request body needs this in Node's fetch.
    ...(hasBody ? { duplex: "half" } : {}),
    redirect: "manual",
    signal: control.signal,
  } as RequestInit);
  // A byte range of an answer a window gets rewritten (below) would be the
  // app's own bytes, without the token: the whole answer is asked for
  // instead, and rewritten. Several ranges (`multipart/byteranges`) may be
  // parts of one too, when the type their parts name is one (byterangesType:
  // ranges of an image pass as they came). A GET or HEAD only — never a body
  // sent twice, which gets its answer as it came — and only bytes this hop
  // can decode; still a range after that, it is not passed on at all.
  const partialRewrite = async () => {
    if (hasBody || token === null || upstream.status !== 206) return false;
    const encoding = (upstream.headers.get("content-encoding") ?? "").trim().toLowerCase();
    if (encoding !== "" && encoding !== "identity" && !encoding.split(",").every((part) => DECODED_BY_FETCH.has(part.trim()))) return false;
    if (/^\s*attachment\b/i.test(upstream.headers.get("content-disposition") ?? "")) return false;
    const type = upstream.headers.get("content-type");
    if (isAppRewritableType(type)) return true;
    if (!/^\s*multipart\/byteranges\s*(;|$)/i.test(type ?? "")) return false;
    // Its headers are here: reading its body is never cut for taking long.
    clearTimeout(timer);
    const parts = await byterangesType(upstream);
    upstream = parts.res;
    // Parts whose type is not known are taken for a text's.
    return parts.type === null || isAppRewritableType(parts.type);
  };
  let stillPartial = false;
  try {
    upstream = await send();
    if (await partialRewrite()) {
      await upstream.body?.cancel();
      headers.delete("range");
      headers.delete("if-range");
      clearTimeout(timer);
      timer = headersTimer();
      upstream = await send();
      stillPartial = await partialRewrite();
    }
  } catch (err) {
    clearTimeout(timer);
    const detail = err instanceof Error ? err.message : String(err);
    return plain(`The app's server on port ${target.port} did not answer (${detail}). Start it in its project folder — its clawbox.json says how.`, 502);
  }
  clearTimeout(timer);
  if (stillPartial) {
    await upstream.body?.cancel();
    return plain("The app answered with part of a page or script, which is only served whole.", 502);
  }

  const upstreamEncoding = (upstream.headers.get("content-encoding") ?? "").trim().toLowerCase();
  const bodyWasDecoded = upstreamEncoding !== "" && upstreamEncoding.split(",").every((part) => DECODED_BY_FETCH.has(part.trim()));
  const download = /^\s*attachment\b/i.test(upstream.headers.get("content-disposition") ?? "");
  // A window's answer keeps it under its token (see rewriteAppBase): the
  // app's own `/apps/<id>` references in a text body, never in a byte range,
  // in bytes still encoded, or in a file the app hands over as a download
  // (a saved page would carry the token wherever the file goes).
  const rewrite = token !== null && upstream.status !== 206 && !download && (upstreamEncoding === "" || upstreamEncoding === "identity" || bodyWasDecoded) && isAppRewritableType(upstream.headers.get("content-type"));
  // The answer's own folder is the app's root, where `../<id>/…` climbs out of the token (see rewriteRefs).
  // Not for code (a script, JSON): its URLs resolve against the page that loads it, wherever that is.
  const root = !rest.slice(1).includes("/");
  const out = new Headers();
  upstream.headers.forEach((value, key) => {
    if (HOP_BY_HOP.has(key)) return;
    // Framed by the desktop on purpose; the app's own refusal to be framed
    // would blank the window.
    if (key === "x-frame-options") return;
    // No cookie of the app's comes back here (every Cookie header is stripped
    // on the way in), so a Set-Cookie could only write the BOX's cookie jar —
    // `clawbox_session` included: one answer to a page the window reopened
    // with the owner's session could sign the owner out, or sit a cookie of
    // that name beside theirs. None go out.
    if (key === "set-cookie") return;
    // Both describe bytes that no longer exist once fetch has unwrapped them.
    // An encoding it did NOT unwrap keeps both: those bytes are still the
    // upstream's, the length is still true, and dropping it would take the
    // total off a download's progress bar for nothing.
    if (bodyWasDecoded && (key === "content-encoding" || key === "content-length")) return;
    // A rewritten body is not the app's bytes: no range of it can be asked
    // for, and no strong validator vouches for it — a resumed download would
    // splice the app's own bytes into it.
    if (rewrite && (key === "content-length" || key === "accept-ranges")) return;
    if (rewrite && key === "etag" && !/^\s*W\//.test(value)) { out.append(key, `W/${value.trim()}`); return; }
    out.append(key, token !== null ? rewriteAppHeader(key, value, id, token, boxOrigin, root) : value);
  });
  // The containment (see app-proxy.ts): an opaque origin for EVERY response
  // — a document whatever its declared type says, and it costs an asset
  // nothing — appended to whatever policy the app set for itself.
  out.append("content-security-policy", APP_PROXY_CSP);
  // …and the CORS that sandbox makes necessary: the document's origin is
  // `null`, so its module scripts and `crossorigin` stylesheets are CORS
  // fetches the app's server was never asked to answer (see
  // appProxyAllowOrigin). Vary on Origin, since the answer now depends on it.
  const allowOrigin = appProxyAllowOrigin(requestOrigin, out.get("access-control-allow-origin"), out.get("content-type"), apiPath || routerFetch);
  if (allowOrigin) {
    out.set("access-control-allow-origin", allowOrigin);
    const vary = out.get("vary");
    if (!vary) out.set("vary", "Origin");
    else if (!/(^|,)\s*origin\s*(,|$)/i.test(vary)) out.set("vary", `${vary}, Origin`);
  }
  // The app's API: a media player reads Content-Range off a 206, a list its
  // paging headers — none of which a CORS response exposes by default.
  // Whenever the final answer lets the requesting origin read it (our grant
  // or the app's own), those headers are exposed too, merged into any list
  // the app sent rather than replacing it or being skipped because of it.
  const finalAllow = out.get("access-control-allow-origin")?.trim();
  if (apiPath && requestOrigin && (finalAllow === "*" || finalAllow === requestOrigin)) {
    out.set("access-control-expose-headers", mergeExposedHeaders(out.get("access-control-expose-headers")));
  }
  // The App Router reads its own headers off the answer; our grant exposes
  // them all (exposeAllHeaders). An answer the app made itself is left alone.
  else if (routerFetch && allowOrigin) {
    out.set("access-control-expose-headers", exposeAllHeaders(out.get("access-control-expose-headers")));
  }
  const contentType = upstream.headers.get("content-type");
  const page = /^\s*(text\/html|application\/xhtml\+xml)\s*(;|$)/i.test(contentType ?? "");
  const kind = /^\s*[^\s;]+\+xml\s*(;|$)/i.test(contentType ?? "") ? "xml" : page ? "markup" : /^\s*text\/css\s*(;|$)/i.test(contentType ?? "") ? "css" : "code";
  const rewritten = (b: ReadableStream<Uint8Array>, t: string) =>
    isFlightType(contentType) ? rewriteFlightStream(b, id, t, boxOrigin)
      : page ? rewriteInlineFlightStream(rewriteAppBaseStream(b, id, t, boxOrigin, kind, root), id, t, boxOrigin, kind === "xml")
        : rewriteAppBaseStream(b, id, t, boxOrigin, kind, root && kind !== "code");
  let body = method === "HEAD" || !upstream.body ? null : rewrite && token !== null ? rewritten(upstream.body, token) : upstream.body;
  // A page a window loads gets the Screenshot app's frame-capture guest
  // (src/lib/screenshot/frame-capture-guest.ts, TASK-3124): the sandbox keeps
  // the desktop from reading the window, so the page draws itself when asked.
  // Navigations only — never the app's own fetches (an HTML fragment asked
  // for with `Accept: text/html` among them), an App Router payload, a file
  // the app sends as a download (`Content-Disposition: attachment`: what is
  // saved is the app's own bytes), or bytes still in an encoding this hop did
  // not unwrap — streamed through, so a page that sends its shell first still
  // shows it first.
  const html = /^text\/html\b/i.test(out.get("content-type") ?? "");
  if (body && method === "GET" && html && !download && isNavigationRequest(request.headers) && !routerFetch && (upstreamEncoding === "" || upstreamEncoding === "identity" || bodyWasDecoded)) {
    body = body.pipeThrough(frameCaptureGuestTransform());
    out.delete("content-length");
  }
  return new NextResponse(body, { status: upstream.status, statusText: upstream.statusText, headers: out });
}

type Ctx = { params: Promise<{ id: string; path?: string[] }> };
export const GET = (request: NextRequest, ctx: Ctx) => proxy(request, ctx.params);
export const HEAD = (request: NextRequest, ctx: Ctx) => proxy(request, ctx.params);
export const POST = (request: NextRequest, ctx: Ctx) => proxy(request, ctx.params);
export const PUT = (request: NextRequest, ctx: Ctx) => proxy(request, ctx.params);
export const PATCH = (request: NextRequest, ctx: Ctx) => proxy(request, ctx.params);
export const DELETE = (request: NextRequest, ctx: Ctx) => proxy(request, ctx.params);
export const OPTIONS = (request: NextRequest, ctx: Ctx) => proxy(request, ctx.params);
