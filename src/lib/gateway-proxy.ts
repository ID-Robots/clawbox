import { NextRequest, NextResponse } from "next/server";
import { hasOwnerSession, personSession } from "./owner-session";
import { mayUseChatKey } from "./chat-scope";
import { mayHaveGatewayToken } from "./openclaw-sharing";
import fs from "fs/promises";
import os from "os";
import net from "net";
import crypto from "crypto";
import { statSync } from "node:fs";
import { envPort } from "./port-probe";
import {
  loadConfiguredOrigins,
  normalizeOrigin,
  resolveOriginsPath,
} from "./control-ui-origins";
import { controlUiEmailDirectiveScript, controlUiLocale } from "./control-ui-email-directives";
import { controlUiSessionGuardScript, injectAtHeadStart } from "./control-ui-session-guard";

const GATEWAY_PORT = envPort(process.env.GATEWAY_PORT, 18789);
const OPENCLAW_CONFIG_PATH = `${
  process.env.CLAWBOX_OPENCLAW_HOME
  || process.env.OPENCLAW_HOME
  || `${process.env.HOME ?? "/home/clawbox"}/.openclaw`
}/openclaw.json`;

const ALLOWED_PROTOS = new Set(["http", "https"]);
const ALLOWED_HOSTS = new Set(
  (process.env.ALLOWED_HOSTS || "clawbox.local,10.42.0.1,10.43.0.1,localhost")
    .split(",")
    .map((h) => h.trim().toLowerCase())
    .filter(Boolean)
);

// Single hostname label — letters/digits/hyphens, no dots, no leading/trailing
// hyphen. It validates the nodename's first label below, and we append `.local`
// to that ourselves; allowing dots in the input would let a host header like
// `evil..local` slip through host comparison. Same regex as MDNS_LABEL_RE in
// scripts/hermes-dashboard-proxy.js, and as HOSTNAME_RE in the rename route, so
// every name a rename can produce is a label all three accept.
const MDNS_LABEL_RE = /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/;

// The names this box calls itself, from the kernel's nodename: the BARE hostname
// and its `<label>.local` form. The bare one is what this missed — a router that
// registers the DHCP hostname, or a LAN with a DNS search domain, serves the
// desktop on `http://clawbox/`, and reflecting `clawbox.local` at that browser
// is the same dead end the rename case was. TASK-808. The LAN-domain form
// (`clawbox.lan`) is deliberately not derived, for the reason written out beside
// systemHostname() in scripts/hermes-dashboard-proxy.js: the DHCP search domain
// is not ours to trust. Reflection here also stays narrower than that proxy's
// guard — this box's two names or a configured origin, never any `<label>.local`.
//
// Read per call, never cached for the process lifetime: a rename applies
// `hostnamectl set-hostname` without restarting this server, so a name captured
// at first use would reflect the old one for the rest of the process's life.
function systemHostnames(): string[] {
  let label: string;
  try {
    // A nodename carrying a domain (`clawbox.lan`) still yields `clawbox`.
    label = os.hostname().trim().toLowerCase().split(".")[0];
  } catch {
    return [];
  }
  if (!MDNS_LABEL_RE.test(label)) return [];
  return [label, `${label}.local`];
}

// Without renamed-host support, ALLOWED_HOSTS was frozen to `clawbox.local`
// at install time, so any rename bounced the user to a NXDOMAIN page when
// the gateway was busy and we fell back to a fixed `clawbox.local` origin.
function isReflectableHost(rawHost: string): boolean {
  if (ALLOWED_HOSTS.has(rawHost)) return true;
  if (net.isIPv4(rawHost)) return true;
  // Last, so a listed name or a LAN IP is answered without the uname(2) call.
  if (systemHostnames().includes(rawHost)) return true;
  return false;
}

// Trusted control UI origins — a narrow escape hatch for genuinely
// cross-origin/custom-origin deployments (see control-ui-origins.ts and
// README). Unlike isReflectableHost() above (host-only, scheme/port-
// agnostic), a configured origin must match EXACTLY: scheme, host, and
// port (including a non-default port) all have to agree with an entry in
// the configured list. A configured hostname does not get reflected on a
// different scheme or port than what was configured.
interface ConfiguredOriginState {
  origins: Set<string>;
  hosts: Set<string>;
}

let cachedConfiguredOrigins: ConfiguredOriginState | undefined;
let cachedConfiguredOriginsSignature: string | undefined;

function configuredOriginsSignature(path: string): string {
  try {
    const stat = statSync(path, { bigint: true });
    return `${path}:${stat.dev}:${stat.ino}:${stat.size}:${stat.mtimeNs}:${stat.ctimeNs}`;
  } catch {
    return `${path}:missing`;
  }
}

function getConfiguredOrigins(): ConfiguredOriginState {
  const path = resolveOriginsPath();
  const signature = configuredOriginsSignature(path);
  if (
    cachedConfiguredOrigins !== undefined &&
    cachedConfiguredOriginsSignature === signature
  ) {
    return cachedConfiguredOrigins;
  }

  const { origins, warnings } = loadConfiguredOrigins(path);
  for (const warning of warnings) {
    console.warn(`[gateway-proxy] ${warning}`);
  }
  cachedConfiguredOrigins = {
    origins: new Set(origins),
    hosts: new Set(origins.map((origin) => new URL(origin).hostname.toLowerCase())),
  };
  cachedConfiguredOriginsSignature = signature;
  return cachedConfiguredOrigins;
}

function isConfiguredOrigin(proto: string, hostHeader: string): boolean {
  const { origin } = normalizeOrigin(`${proto}://${hostHeader}`);
  return origin !== null && getConfiguredOrigins().origins.has(origin);
}

export function redirectToSetup(request: NextRequest): NextResponse {
  const rawProto = request.headers.get("x-forwarded-proto");
  const proto =
    rawProto
      ?.split(",")
      .map((t) => t.trim().toLowerCase())
      .find((t) => ALLOWED_PROTOS.has(t)) ?? "http";
  const hostHeader = request.headers.get("host");
  const rawHost = hostHeader?.toLowerCase().replace(/:\d+$/, "");
  const exactConfiguredMatch =
    !!hostHeader && isConfiguredOrigin(proto, hostHeader);
  // A default-reflectable host (LAN IP / localhost / mDNS name) keeps its broad
  // reflection even when an operator also configures an exact origin for it:
  // configuring `https://10.42.0.1` must not stop plain `http://10.42.0.1` from
  // working on the SoftAP. Configured non-default origins reflect on an exact
  // scheme+host+port match.
  const reflectable =
    !!rawHost && (isReflectableHost(rawHost) || exactConfiguredMatch);
  if (reflectable) {
    try {
      return NextResponse.redirect(new URL(`${proto}://${hostHeader}/setup`), 302);
    } catch {
      // Malformed Host header (e.g. an out-of-range port like `:99999`, which
      // rawHost strips before the reflection check) — fall through to the
      // canonical origin instead of throwing a 500.
    }
  }
  // Not a host we may echo back (a tunnel, a custom domain, a reverse proxy):
  // answer with a RELATIVE Location, which the browser resolves against the
  // origin it is already on. The old fallback was an absolute
  // `http://clawbox.local/setup`, a name that does not resolve for anyone
  // reaching the box remotely (SUP-1027). Nothing from the request is put into
  // the header, so there is no Host-header reflection to worry about either.
  return new NextResponse(null, { status: 302, headers: { Location: "/setup" } });
}

const CLAWBOX_BAR = `<div id="clawbox-bar" style="position:fixed;top:0;left:50%;transform:translateX(-50%);z-index:99999;display:flex;align-items:center;gap:6px;padding:4px 14px;background:rgba(17,24,39,0.92);border:1px solid rgba(249,115,22,0.3);border-top:none;border-radius:0 0 10px 10px;font-family:system-ui,sans-serif;font-size:12px;color:#d1d5db;backdrop-filter:blur(8px);box-shadow:0 2px 8px rgba(0,0,0,0.3)">
<svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="#f97316" stroke-width="2.5" stroke-linecap="round" stroke-linejoin="round"><path d="M12 2L2 7l10 5 10-5-10-5z"/><path d="M2 17l10 5 10-5"/><path d="M2 12l10 5 10-5"/></svg>
<a href="/" style="color:#f97316;text-decoration:none;font-weight:600">ClawBox</a>
</div>`;

type GatewaySecretRef =
  { source: "env" | "file" | "exec"; provider: string; id: string };

function isNonEmptyString(value: unknown): value is string {
  return typeof value === "string" && value.trim().length > 0;
}

export function isGatewaySecretRef(value: unknown): value is GatewaySecretRef {
  if (!value || typeof value !== "object" || Array.isArray(value)) return false;
  const ref = value as Record<string, unknown>;
  const keys = Object.keys(ref);
  const source = ref.source;
  if (source === "env" || source === "file" || source === "exec") {
    // source is a valid enum and id/provider are non-empty strings, so with
    // exactly 3 keys they must be {source, id, provider} — no need to re-assert
    // each key is present.
    if (!isNonEmptyString(ref.id)) return false;
    return keys.length === 3 && isNonEmptyString(ref.provider);
  }
  return false;
}

function isGatewayTokenInterpolation(value: unknown): value is string {
  return typeof value === "string" && /^\$\{.+\}$/.test(value);
}

async function readGatewayTokenInput(): Promise<unknown> {
  try {
    const raw = await fs.readFile(OPENCLAW_CONFIG_PATH, "utf-8");
    const config = JSON.parse(raw);
    return config?.gateway?.auth?.token || "";
  } catch {
    return "";
  }
}

export async function getGatewayToken(): Promise<string> {
  const token = await readGatewayTokenInput();
  // ClawBox cannot resolve managed refs safely. Do not serialize a SecretRef
  // object or an unresolved ${ENV} marker into the browser as an auth token.
  return typeof token === "string" && !isGatewayTokenInterpolation(token)
    ? token
    : "";
}

// Legacy literal that earlier ClawBox builds wrote into `gateway.auth.token`.
// Public knowledge (it's in the open-source git history), so any device still
// carrying it gets rotated to a per-device random token on the next configure
// or reset.
const LEGACY_GATEWAY_TOKEN = "clawbox";
const MIN_GATEWAY_TOKEN_LENGTH = 32;

/**
 * Returns null for an externally managed token, the existing per-device
 * literal token when strong, or a fresh token when the on-disk value is
 * missing, the legacy literal `"clawbox"`, malformed, or too short.
 *
 * Caller is responsible for persisting the returned value (via
 * `runOpenclawConfigSet`, `runCommand`, or a direct seed write).
 */
export async function getOrGenerateGatewayToken(): Promise<string | null> {
  const existing = await readGatewayTokenInput();
  if (isGatewaySecretRef(existing) || isGatewayTokenInterpolation(existing)) {
    return null;
  }
  if (
    typeof existing === "string" &&
    existing &&
    existing !== LEGACY_GATEWAY_TOKEN &&
    existing.length >= MIN_GATEWAY_TOKEN_LENGTH
  ) {
    return existing;
  }
  return crypto.randomBytes(32).toString("hex");
}

/**
 * The token a Control UI page may carry for this request: the owner's session,
 * or another ClawBox user's while the owner shares OpenClaw
 * (src/lib/openclaw-sharing.ts) — otherwise none at all.
 */
async function gatewayTokenFor(request: NextRequest): Promise<string> {
  if (await hasOwnerSession(request)) return await getGatewayToken();
  return (await mayHaveGatewayToken(await personSession(request))) ? await getGatewayToken() : "";
}

/**
 * Fetches the gateway SPA HTML and injects the ClawBox bar, the auth token and
 * the `EMAIL:` directive handling. Its one caller is the catch-all gateway
 * route (`src/app/[...gateway]/route.ts`), which reaches it only for a
 * NAVIGATION — a script `fetch()` for the same path is proxied as bytes.
 */
export async function serveGatewayHTML(
  request: NextRequest
): Promise<NextResponse> {
  try {
    // The token is injected ONLY for a caller who proved they are the owner —
    // or, while the owner shares OpenClaw, another signed-in ClawBox user
    // (`gatewayTokenFor`). A cookie is required either way.
    //
    // This page is the one place a gateway credential leaves the device, and
    // it used to be handed to anyone who could reach a path that landed here.
    // Several could, without a session: `/fonts/…` is an unconditional public
    // prefix, middleware matches on a LOWER-CASED path while the router uses
    // the raw one (so `/Login`, `/Manifest.json`, `/SW.JS` folded into the
    // public list and then fell through to this route), and the middleware
    // matcher skips `fonts/` and `images/` entirely. Each was a full gateway
    // credential on the open internet through the tunnel.
    //
    // Gating HERE rather than only patching those paths is the point: this
    // route owns the secret, so it does not matter which gate upstream is
    // wrong or is added wrongly later. Without a session the shell is still
    // served — first-boot and the login redirect keep working — it simply
    // carries no token, and the UI then asks for one the normal way.
    const [res, gatewayToken] = await Promise.all([
      fetch(`http://127.0.0.1:${GATEWAY_PORT}/`, {
        cache: "no-store",
        signal: AbortSignal.timeout(3000),
      }),
      gatewayTokenFor(request),
    ]);
    if (!res.ok) {
      return redirectToSetup(request);
    }
    let html = await res.text();

    const safeToken = gatewayToken
      ? JSON.stringify(gatewayToken)
          .replace(/&/g, "\\u0026")
          .replace(/</g, "\\u003c")
          .replace(/>/g, "\\u003e")
      : "";
    // Script to set WebSocket URL + token so the OpenClaw UI auto-connects
    // to the gateway. The SPA stores settings in localStorage (field
    // "gatewayUrl") and tokens in sessionStorage under per-URL key
    // "openclaw.control.token.v1:<normalized_ws_url>".
    //
    // Use the SAME origin as the page (no port). The production server's
    // WebSocket upgrade proxy forwards ws[s]://<host>/ to the gateway on
    // port ${GATEWAY_PORT}, which works on the LAN, through HTTPS, and
    // through the Cloudflare tunnel (which only exposes port 80/443).
    // Stale gatewayUrl with ":${GATEWAY_PORT}" baked in is overwritten so
    // older sessions migrate automatically.
    const wsScript = `<script>
(function(){
  var SK="openclaw.control.settings.v1";
  var TP="openclaw.control.token.v1:";
  try{
    var wsUrl=(location.protocol==="https:"?"wss://":"ws://")+location.host;
    var s=JSON.parse(localStorage.getItem(SK)||"{}");
    if(s.gatewayUrl!==wsUrl){s.gatewayUrl=wsUrl;localStorage.setItem(SK,JSON.stringify(s))}
    ${safeToken ? `var t=${safeToken};var tk=TP+wsUrl;if(sessionStorage.getItem(tk)!==t){sessionStorage.setItem(tk,t)}` : ""}
    // Inject gatewayUrl+token into URL hash so the SPA auto-connects on first load
    if(!location.hash.includes("gatewayUrl")){
      var h=new URLSearchParams(location.hash.replace(/^#/,""));
      h.set("gatewayUrl",wsUrl);
      ${safeToken ? `h.set("token",t);` : ""}
      location.replace(location.pathname+location.search+"#"+h.toString());
    }
  }catch(e){}
})();
</script>`;
    // TASK-700: the gateway's own Control UI chat is a third `webchat` surface
    // and showed `EMAIL:<uid>` as a bare internal id. No outbound hook can
    // separate it from ClawBox's own two chats, so the directive handling rides
    // in with the bar — on the page ClawBox already serves and already injects
    // into. Not gated on the owner session: the shell is served without one and
    // an id on screen is not a credential.
    const emailDirectives = controlUiEmailDirectiveScript(await controlUiLocale());
    // A replacer FUNCTION, not a string: `$&`, `` $` ``, `$'` and `$1` are
    // substitutions inside a replacement string, and the injected script now
    // carries a translated label — one `$'` from a translator would otherwise
    // duplicate the rest of the document into the page.
    html = html.replace(
      /<body\b[^>]*>/i,
      (match) => `${match}${CLAWBOX_BAR}${wsScript}${emailDirectives}`,
    );
    // A lapsed session takes this chat to /login like every other page of the
    // box (src/lib/control-ui-session-guard.ts). First thing in <head>, ahead
    // of the UI's own scripts, so the socket it opens is one the guard sees.
    html = injectAtHeadStart(html, controlUiSessionGuardScript());
    return new NextResponse(html, {
      status: 200,
      headers: {
        "Content-Type": "text/html; charset=utf-8",
        "Cache-Control": "no-cache",
      },
    });
  } catch {
    return redirectToSetup(request);
  }
}

// ─── Gateway HTTP proxy ───
//
// /assets/* and /api/* used to reach the gateway through next.config.ts
// `beforeFiles` rewrites. Next's rewrite proxy stamps its OWN
// x-forwarded-{for,host,proto,port} onto every hop it makes, and OpenClaw 2
// refuses any request presenting proxy attribution from an address it was not
// told to trust: 403 {"type":"proxy_attribution_required"}. So the Control UI
// 403'd on every asset — /chat itself still rendered (serveGatewayHTML fetches
// it server-side and never forwards those headers) and not one byte of its JS
// or CSS did, which is the "OpenClaw app is a dark rectangle" report.
//
// production-server.js already fixed this for WebSocket upgrades by DROPPING
// the forwarded-client headers, so each proxied hop looks like the clean
// loopback client it really is. This is that same strip for ordinary HTTP —
// keep the two header sets in sync.
//
// Deliberately NOT solved with `gateway.trustedProxies`: that trusts the hop
// but then rejects any request whose resolved client IP is itself loopback
// (`isLoopbackAddress(clientIp)` -> unattributable-proxy), so browsing the
// desktop from the box's own browser would keep 403ing.
//
// The phone link is the one place attribution is SENT rather than dropped,
// and it is a WebSocket path only (/phone-ws, scripts/phone-upgrade.js): the
// list does list loopback while phone pairing is on, which leaves this strip
// unchanged — a request with no forwarded header at all is still the clean
// `direct-local` client to the core (2026.10.3 checks that case first).
const FORWARDED_CLIENT_HEADERS = new Set([
  "x-real-ip", "forwarded", "true-client-ip", "cdn-loop",
  "cf-connecting-ip", "cf-connecting-ipv6", "cf-ipcountry", "cf-visitor", "cf-ray", "cf-warp-tag-id",
]);

// Connection-scoped headers must not be forwarded to the upstream hop, and
// undici rejects some of them outright on an outgoing fetch.
const HOP_BY_HOP_HEADERS = new Set([
  "connection", "keep-alive", "transfer-encoding", "upgrade",
  "proxy-authenticate", "proxy-authorization", "te", "trailer",
]);

/** Statuses whose response must not carry a body (undici throws if one does). */
const BODILESS_STATUSES = new Set([204, 205, 304]);

/**
 * The request headers to send upstream: everything the client sent, minus the
 * forwarded-client family (the whole point — see above), minus hop-by-hop
 * headers, with Origin rewritten to the port-less loopback form the gateway's
 * `controlUi.allowedOrigins` allowlist carries. Exported for the unit test.
 */
export function gatewayProxyHeaders(source: Headers): Headers {
  const headers = new Headers();
  source.forEach((value, name) => {
    const lc = name.toLowerCase();
    if (lc.startsWith("x-forwarded-")) return;
    if (FORWARDED_CLIENT_HEADERS.has(lc)) return;
    if (HOP_BY_HOP_HEADERS.has(lc)) return;
    // Let undici derive Host from the upstream URL, and never let a client's
    // Content-Length describe a body we may re-frame.
    if (lc === "host" || lc === "content-length") return;
    headers.set(name, value);
  });
  headers.set("origin", "http://127.0.0.1");
  // The gateway would happily gzip for us, but undici transparently decodes the
  // body while the upstream Content-Encoding header would survive the copy —
  // ask for identity instead of shipping a header that lies about the bytes.
  headers.set("accept-encoding", "identity");
  return headers;
}

// ─── Chat media the agent sends ───
//
// A file the agent sends in the web chat arrives as a root-relative gateway URL,
//
//   /api/chat/media/outgoing/<session-key>/<id>/full
//
// which the chat card links to and the browser fetches through this proxy. The
// gateway answers that route only with its bearer token, and the browser has
// none: the dashboard authenticates the person with the session cookie, and the
// gateway credential is deliberately kept off the wire (see serveGatewayHTML).
// So every download the agent offered came back 401 (TASK-892).
//
// The proxy attaches the bearer itself, and only when ALL of these hold:
//   - the request is a GET or HEAD (a read — nothing is created or changed);
//   - the path is inside the outgoing chat-media tree, judged segment by
//     segment so no dot-segment, encoded separator or empty segment can point
//     the credential at any other gateway endpoint;
//   - the caller holds the OWNER's session (hasOwnerSession — the same check
//     that guards the token in serveGatewayHTML), or another ClawBox user's
//     and the file is filed under one of their own chat sessions
//     (`mayFetchChatMedia`). Middleware already refuses a caller with no
//     session, and lets a non-owner user into no other part of the /api tree;
//     this check stands on its own anyway, because this function owns the
//     secret and must not depend on a gate upstream.
// Every other /api path is proxied exactly as before, without a bearer.
const CHAT_MEDIA_OUTGOING_PREFIX = "/api/chat/media/outgoing/";
const CHAT_MEDIA_SEGMENT_RE = /^[A-Za-z0-9._~%:@-]+$/;
const UNSAFE_DECODED_SEGMENT_RE = /[\\/\u0000-\u001f\u007f]/;

/**
 * True when `pathname` names a file in the gateway's outgoing chat-media tree
 * and nothing else. Exported for the unit test.
 */
export function isChatMediaOutgoingPath(pathname: string): boolean {
  if (!pathname.startsWith(CHAT_MEDIA_OUTGOING_PREFIX)) return false;
  const segments = pathname.slice(CHAT_MEDIA_OUTGOING_PREFIX.length).split("/");
  if (segments.length < 2) return false;
  for (const segment of segments) {
    if (!CHAT_MEDIA_SEGMENT_RE.test(segment)) return false;
    let decoded: string;
    try {
      decoded = decodeURIComponent(segment);
    } catch {
      return false;
    }
    if (decoded === "." || decoded === ".." || UNSAFE_DECODED_SEGMENT_RE.test(decoded)) {
      return false;
    }
  }
  return true;
}

/**
 * The session a chat-media path is filed under — its first segment after the
 * prefix, decoded (`agent%3Amain%3Amain` → `agent:main:main`) — or null.
 */
export function chatMediaSessionKey(pathname: string): string | null {
  if (!isChatMediaOutgoingPath(pathname)) return null;
  try {
    return decodeURIComponent(pathname.slice(CHAT_MEDIA_OUTGOING_PREFIX.length).split("/")[0]);
  } catch {
    return null;
  }
}

/**
 * May this request have the gateway's bearer attached to a chat-media read?
 * The owner's browser, for any of the owner's conversations; another ClawBox
 * user's, only for a file filed under one of THEIR sessions
 * (src/lib/chat-scope.ts) — the pictures the agent sent in their own chat.
 */
async function mayFetchChatMedia(request: NextRequest): Promise<boolean> {
  if (await hasOwnerSession(request)) return true;
  const person = await personSession(request);
  if (!person || person.isOwner) return false;
  if (mayUseChatKey(person, chatMediaSessionKey(request.nextUrl.pathname))) return true;
  // A shared Control UI lists every conversation, and its pictures with them.
  return await mayHaveGatewayToken(person);
}

/**
 * Reverse-proxy one request to the OpenClaw gateway with client attribution
 * stripped. Path and query come from the request itself, so the caller does not
 * have to reassemble a catch-all segment.
 *
 * No timeout: /api/* carries the gateway's streaming endpoints, and an
 * AbortSignal would cut a long-lived response at the deadline.
 */
export async function proxyGatewayRequest(request: NextRequest): Promise<NextResponse> {
  const upstream = `http://127.0.0.1:${GATEWAY_PORT}${request.nextUrl.pathname}${request.nextUrl.search}`;
  const method = request.method.toUpperCase();
  const hasBody = method !== "GET" && method !== "HEAD";
  const chatMedia = !hasBody && isChatMediaOutgoingPath(request.nextUrl.pathname);

  const upstreamHeaders = gatewayProxyHeaders(request.headers);
  if (chatMedia) {
    // Never pass on a credential the browser chose: the owner's request gets
    // the gateway's own token, anyone else's gets none at all.
    upstreamHeaders.delete("authorization");
    const token = (await mayFetchChatMedia(request)) ? await getGatewayToken() : "";
    if (token) upstreamHeaders.set("authorization", `Bearer ${token}`);
  }

  let res: Response;
  try {
    res = await fetch(upstream, {
      method,
      headers: upstreamHeaders,
      body: hasBody ? request.body : undefined,
      // Streaming request bodies need the half-duplex opt-in; it is not in the
      // DOM RequestInit type Next ships, hence the cast.
      ...(hasBody ? { duplex: "half" } : {}),
      redirect: "manual",
      cache: "no-store",
    } as RequestInit);
  } catch {
    return NextResponse.json(
      { error: "Gateway unavailable" },
      { status: 502, headers: { "Cache-Control": "no-store" } }
    );
  }

  const headers = new Headers(res.headers);
  // A chat-media download keeps its Content-Length (the card can show the
  // size, the browser shows progress) — but only when the gateway sent the
  // bytes unencoded, so the length describes exactly what is forwarded.
  // Content-Type and Content-Disposition are copied with the rest.
  const keepLength = chatMedia && !res.headers.get("content-encoding");
  headers.delete("content-encoding");
  if (!keepLength) headers.delete("content-length");
  for (const name of HOP_BY_HOP_HEADERS) headers.delete(name);

  return new NextResponse(BODILESS_STATUSES.has(res.status) ? null : res.body, {
    status: res.status,
    statusText: res.statusText,
    headers,
  });
}
