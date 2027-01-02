import { NextResponse } from "next/server";
import type { NextRequest } from "next/server";
import fs from "fs";
import path from "@/lib/runtime-path";
import { verifyMcpBearer } from "@/lib/mcp-token";
import { isPublicGatewayAsset } from "@/lib/gateway-static";
import { readEdition } from "@/lib/edition-source";
import { isBootstrapAllowedPath } from "@/lib/setup-api-gate";
import { isClawBoxAppAgent } from "@/lib/clawbox-app";
import { isSetupApiPath } from "@/lib/clawbox-namespaces";
import { UPDATE_LOCK_HEADER, UPDATE_LOCK_KEY, UPDATING_PAGE } from "@/lib/update-lock";
import { UI_LANGUAGE_READ } from "@/lib/ui-language-read";
import { isAllowedHostHeader, isTunnelRequest, systemHostLabel } from "@/lib/host-allowlist";
import { PAIRED_DEVICES_CONFIG_KEY, USERS_CONFIG_KEY, identityFromClaims, pairedDeviceIds, parseUserRegistry, registryVersions } from "@/lib/session-identity";
import type { SessionIdentity } from "@/lib/session-identity";
import { ownerUsername } from "@/lib/owner-username";
import {
  NON_OWNER_HOME,
  OPENCLAW_SHARED_KEY,
  nonOwnerVerdict,
  openclawSharedFrom,
  requestIntent,
} from "@/lib/non-owner-scope";
import { sessionExpiredHeaders } from "@/lib/session-expiry";
import { ORG_MODE_KEY, orgModeFrom } from "@/lib/org-mode";
import { APP_PROXY_NEXT_URL_HEADER, APP_REOPEN_PAGE_CSP, appReopenPage } from "@/lib/app-window";
import { splitAppTokenPath, verifyAppToken } from "../scripts/app-proxy-token.js";

// ─── Setup completion ────────────────────────────────────────────────────────
//
// Before the owner has set a password there is no session cookie to have, so a
// narrow allow-list of wizard routes must pass through unauthenticated. We
// mirror config-store's CONFIG_ROOT resolution to read that state. Cached by
// mtime so the per-request hit is one stat() in the steady state.

const CONFIG_ROOT = process.env.CLAWBOX_ROOT
  || (process.env.NODE_ENV === "development" ? process.cwd() : "/home/clawbox/clawbox");
const CONFIG_PATH = path.join(CONFIG_ROOT, "data", "config.json");

interface ConfigSnapshot {
  mtimeMs: number;
  setupComplete: boolean;
  passwordConfigured: boolean;
  sessionGen: number;
  /**
   * An update owns the box. Read from the same cached snapshot as everything
   * else here, so the lock costs no extra I/O: config.json is already stat'd
   * per request and re-read only when its mtime moves.
   */
  updateInProgress: boolean;
  // Webapp ids whose InstalledMeta says `public: true` — served read-only
  // over GET /setup-api/webapps without a session (see step 5 below).
  publicWebapps: ReadonlySet<string>;
  // ClawBox users other than the owner (TASK-1256): username → the session
  // version their cookie must carry. Removing a user drops the entry, which is
  // what revokes their sessions here.
  users: ReadonlyMap<string, string>;
  /** The phones paired by QR code that are still listed (TASK-3703). */
  devices: ReadonlySet<string>;
  /** The owner shares OpenClaw with every signed-in user (src/lib/non-owner-scope.ts). */
  openclawShared: boolean;
  /** An organisation box: a user gets Chat, Files and their own Settings (src/lib/org-mode.ts). */
  orgMode: boolean;
}

const NO_PUBLIC_WEBAPPS: ReadonlySet<string> = new Set();
const NO_USERS: ReadonlyMap<string, string> = new Map();

function publicWebappIds(installedMeta: unknown): ReadonlySet<string> {
  if (typeof installedMeta !== "object" || installedMeta === null) return NO_PUBLIC_WEBAPPS;
  const ids = Object.entries(installedMeta as Record<string, unknown>)
    .filter(([, meta]) => typeof meta === "object" && meta !== null && (meta as { public?: unknown }).public === true)
    .map(([id]) => id);
  return ids.length ? new Set(ids) : NO_PUBLIC_WEBAPPS;
}

let configCache: ConfigSnapshot | null = null;

function readConfigCached(): ConfigSnapshot {
  // ONE descriptor for the mtime AND the bytes.
  //
  // This used to be `statSync(CONFIG_PATH)` followed by a separate
  // `readFileSync(CONFIG_PATH)` — two lookups of the same NAME, with the
  // cache key taken from the first and the contents from the second. The
  // config store writes a temp file and renames it over this path, so a
  // rename landing between the two calls gives the OLD file's mtime with the
  // NEW file's contents, and the pair is then cached under that key: the
  // snapshot stays wrong until some later write moves the mtime again. On a
  // file that decides `setup_complete`, `password_configured` and the session
  // generation, a stale cached answer is an auth decision made on the wrong
  // data. `fstat` on an open handle describes the very inode the bytes are
  // read from, so the two can no longer disagree.
  //
  // Costs open+fstat+close instead of one stat in the steady state — a few
  // microseconds per request, which is worth a snapshot that cannot be
  // internally inconsistent.
  let fd: number | undefined;
  try {
    fd = fs.openSync(CONFIG_PATH, "r");
    const stat = fs.fstatSync(fd);
    if (configCache && configCache.mtimeMs === stat.mtimeMs) return configCache;
    const raw = fs.readFileSync(fd, "utf-8");
    const parsed = JSON.parse(raw) as {
      setup_complete?: unknown;
      password_configured?: unknown;
      session_generation?: unknown;
      "pref:installed_meta"?: unknown;
      [UPDATE_LOCK_KEY]?: unknown;
      [USERS_CONFIG_KEY]?: unknown;
      [PAIRED_DEVICES_CONFIG_KEY]?: unknown;
      [OPENCLAW_SHARED_KEY]?: unknown;
      [ORG_MODE_KEY]?: unknown;
    };
    const sessionGen = typeof parsed.session_generation === "number" && Number.isFinite(parsed.session_generation)
      ? parsed.session_generation
      : 0;
    configCache = {
      mtimeMs: stat.mtimeMs,
      setupComplete: parsed.setup_complete === true,
      passwordConfigured: parsed.password_configured === true,
      sessionGen,
      updateInProgress: parsed[UPDATE_LOCK_KEY] === true,
      publicWebapps: publicWebappIds(parsed["pref:installed_meta"]),
      users: registryVersions(parseUserRegistry(parsed[USERS_CONFIG_KEY], ownerUsername())),
      devices: pairedDeviceIds(parsed[PAIRED_DEVICES_CONFIG_KEY]),
      openclawShared: openclawSharedFrom(parsed[OPENCLAW_SHARED_KEY]),
      orgMode: orgModeFrom(parsed[ORG_MODE_KEY]),
    };
    return configCache;
  } catch (err) {
    // A config.json that is genuinely ABSENT is a first-boot device: the
    // bootstrap window has to open or the wizard can never run.
    //
    // A config.json that EXISTS but won't parse is a different animal — a
    // provisioned box with a corrupt or truncated file, or one an attacker
    // just clobbered. Treating that as "pre-setup" is fail-OPEN and hands
    // back the whole unauthenticated window on a device that has an owner
    // (TASK-446, crit11 note). Fail closed instead: assume set up and
    // password-configured, so everything needs a session.
    const missing = (err as NodeJS.ErrnoException)?.code === "ENOENT";
    configCache = {
      mtimeMs: -1,
      setupComplete: !missing,
      passwordConfigured: !missing,
      sessionGen: 0,
      // Fail OPEN for this one, unlike the auth fields above: a corrupt
      // config.json is not evidence of an update, and locking the desktop on it
      // would take away the surfaces the owner needs to fix the box.
      updateInProgress: false,
      publicWebapps: NO_PUBLIC_WEBAPPS,
      // No non-owner can sign in on a box whose config cannot be read: fail
      // closed to "only the owner exists".
      users: NO_USERS,
      devices: new Set<string>(),
      // Closed like the users: an unreadable switch shares nothing.
      openclawShared: false,
      // A home box: no user can sign in on an unreadable config anyway (users
      // above), and this is the reading that hides nothing from the owner.
      orgMode: false,
    };
    return configCache;
  } finally {
    // Every branch above RETURNS — the cache hit, the parsed snapshot, the
    // failure — so the close belongs here and nowhere else. This runs on the
    // per-request path: a descriptor left on any one of them exhausts the
    // process within minutes of ordinary browsing.
    if (fd !== undefined) {
      try {
        fs.closeSync(fd);
      } catch {
        // Nothing useful to do about a close that fails, and a middleware that
        // threw here would 500 every request over it.
      }
    }
  }
}

/**
 * The first-boot bootstrap window: no owner credential exists yet, so a subset
 * of /setup-api/* (see src/lib/setup-api-gate.ts) is reachable without a
 * session because there is no session to have.
 *
 * Gated on `password_configured`, NOT on `setup_complete`. The old gate used
 * setup_complete alone, which meant a box that had set a password but not
 * finished (or resumed) the wizard — and, after the factory-reset incident, a
 * box whose config.json had simply lost the key — served setup/reset,
 * update/run, system/power and install/run-step to anyone on the open AP.
 * Once a password exists there is someone to log in as, so the window shuts.
 *
 * `password_configured` here is the config-store flag only; middleware is a
 * synchronous hot path and cannot shell out to `passwd -S` per request. The
 * handlers that care about config-vs-shadow drift (system/credentials) resolve
 * the authoritative answer themselves via src/lib/system-password.ts.
 */
function isBootstrapWindowOpen(): boolean {
  const cfg = readConfigCached();
  return !cfg.setupComplete && !cfg.passwordConfigured;
}

// Current session generation — bumped on password change to revoke every cookie
// minted earlier (see src/lib/auth.ts). Defaults to 0, so cookies are only ever
// rejected here once a password change has actually happened.
function currentSessionGeneration(): number {
  return readConfigCached().sessionGen;
}

// ─── Captive Portal ──────────────────────────────────────────────────────────

function getPortalUrl(): string {
  const raw = process.env.PORTAL_URL;
  if (raw) {
    try {
      new URL(raw);
      return raw;
    } catch {
      console.error(`[proxy] Invalid PORTAL_URL: ${raw}, using default`);
    }
  }
  return "http://10.42.0.1/";
}

const PORTAL_URL = getPortalUrl();

const REDIRECT_PATHS = new Set([
  "/generate_204",
  "/gen_204",
  "/connecttest.txt",
  "/redirect",
  "/ncsi.txt",
  "/canonical.html",
  "/success.txt",
]);

const APPLE_PATHS = new Set([
  "/hotspot-detect.html",
  "/library/test/success.html",
]);

// ─── Auth ────────────────────────────────────────────────────────────────────

// `/fonts/` and `/images/` are deliberately NOT here any more. `/fonts/` is
// admitted by step 2a below (`isPublicGatewayAsset`: GET/HEAD, and only a file
// with a static extension — which every file in public/fonts/ and the Control
// UI's own /fonts tree has), so a bare prefix here only widened that to
// `/fonts/anything`, and `/images/` was a prefix for a tree that has never
// existed on this box. Either one let an unauthenticated navigation fall
// through the router to the gateway catch-all, which is the route that owns
// the gateway token; that route gates the token on its own now, but a path
// nobody serves should reach /login, not the SPA shell.
const PUBLIC_PREFIXES = [
  "/login",
  "/login-api",
  "/_next/",
];

// The wizard PAGE. Public only while the device has no owner credential — the
// same window its API surface is open in.
//
// Once a password exists, a half-finished or resumed wizard has to log in
// first. That isn't just tidiness: it is what makes the API allow-list
// survivable. CredentialsStep's password POST hands back a session cookie, so
// steps 4-5 (AI models, Telegram, setup/complete) run authenticated and need no
// pre-auth carve-out at all. A user who comes back in a fresh browser gets
// /login?redirect=/setup and lands right back on the step they left.
const WIZARD_PAGE_PREFIX = "/setup";

function isWizardPagePath(pathname: string): boolean {
  return pathname === WIZARD_PAGE_PREFIX || pathname.startsWith(WIZARD_PAGE_PREFIX + "/");
}

// Endpoints the unauthenticated /login + /setup pages must reach before a
// session exists. Everything else under /setup-api/ requires a session
// once SESSION_SECRET is provisioned (i.e. post-setup); pre-setup the
// SESSION_SECRET short-circuit below keeps the wizard fully functional.
const PRE_AUTH_API_PATHS = new Set([
  "/setup-api/setup/status",
  // Hit by the clawbox-heartbeat.timer systemd unit every 5 min via curl
  // against loopback. The handler itself does no privileged work — it
  // just nudges the in-process portal-heartbeat helper, which only POSTs
  // to the portal when a `claw_*` token is already configured. Letting
  // it through pre-auth keeps the timer working on a freshly-booted
  // device before the user has logged in (or after they've logged out).
  "/setup-api/portal/heartbeat-tick",
]);

// A trial VM's doors (TASK-3117, docs/agents/trial-vm.md), public only on a box
// with /etc/clawbox/trial.env: everywhere else they answer as any unknown path
// did before them. One stat, and only for these paths. The pool agent's
// hand-over holds no cookie; its route takes only this box's own loopback and
// applies nothing but the root-owned claim file the agent wrote.
const TRIAL_ENV_PATH = "/etc/clawbox/trial.env";
const TRIAL_PUBLIC_PATHS = new Set([
  "/setup-api/trial/apply",
  // The pool agent's hand-over of the named tunnel; the same rules as apply.
  "/setup-api/trial/tunnel",
  // The pool agent's hand-over of a new sign-in link (TASK-3657); the same rules again.
  "/setup-api/trial/login-refresh",
  // The one-time sign-in link the portal sends the owner to after a claim.
  "/trial-login",
]);

function isTrialPublicPath(pathname: string): boolean {
  if (!TRIAL_PUBLIC_PATHS.has(pathname)) return false;
  try {
    fs.statSync(TRIAL_ENV_PATH);
    return true;
  } catch {
    return false;
  }
}

// Loopback proxy paths used by openclaw (a separate process with no session
// cookie) to reach llama.cpp / Ollama / the memory embedder through Next.js.
// The proxy routes enforce their own service-to-service bearer-token check via
// `verifyLocalAiBearer` in src/lib/local-ai-proxy.ts, so the session gate
// here would only break openclaw without adding any real security: a stale
// 401 from middleware just trips openclaw's auth-failure cooldown and
// kills every chat turn against a local model — and, for the embed prefix,
// every memory search, since OpenClaw's embedding client retries a refused
// request three times inside two seconds and then gives up.
const LOOPBACK_PROXY_PREFIXES = [
  "/setup-api/local-ai/llamacpp",
  "/setup-api/local-ai/ollama",
  "/setup-api/local-ai/embed",
  // Claude Code's Messages API on the box's engine, for `local` coding runs
  // (TASK-2501 PR-E): the run holds no cookie, and the route checks the local
  // coding token itself (src/lib/local-anthropic-route.ts) — none, 401.
  "/setup-api/local-ai/anthropic",
  // The box's local model for its apps (TASK-3509): a server app or a
  // sandboxed web app holds no cookie, and the route checks the app's own key
  // itself (src/lib/local-ai-app-route.ts) — none, unknown or revoked, 401.
  // The owner's list and revoke live outside it, at /setup-api/local-ai/app-keys.
  "/setup-api/local-ai/apps",
  // The staff MCP relay (TASK-2377): the gateway calls it for a member of
  // staff's agent with that member's relay token, which the route checks
  // itself (src/lib/staff-mcp-relay.ts) — no cookie, no token, 401.
  "/setup-api/staff-mcp",
];

// Which /setup-api/* routes are reachable during the first-boot bootstrap
// window lives in src/lib/setup-api-gate.ts as an ALLOW-list. See that file for
// why the previous deny-list (`PRE_AUTH_SENSITIVE_PREFIXES`) was inverted:
// every route nobody remembered to name was served unauthenticated on the open
// `ClawBox-Setup` AP, which is how setup/reset, update/run, system/power and
// install/run-step ended up pre-auth (TASK-443/446).

// Paths that exist ONLY because next.config.ts rewrites them to the OpenClaw
// gateway (see the edition check in the middleware body).
const GATEWAY_ONLY_EXACT = new Set(["/favicon.svg", "/favicon-32.png"]);
const GATEWAY_ONLY_PREFIXES = ["/api", "/assets"];



/**
 * A page the owner looks at, as opposed to an API, an asset or the gateway.
 *
 * Deliberately narrow: the desktop and the standalone app pages. The gateway UI
 * is left reachable because the assistant answers on it throughout an update,
 * and /login stays reachable so an expired session is still recoverable.
 */
function isDesktopPagePath(pathname: string): boolean {
  if (pathname === UPDATING_PAGE) return false;
  return pathname === "/" || pathname === "/app" || pathname.startsWith("/app/");
}

function isGatewayOnlyPath(pathname: string): boolean {
  if (GATEWAY_ONLY_EXACT.has(pathname)) return true;
  return GATEWAY_ONLY_PREFIXES.some((p) => pathname === p || pathname.startsWith(p + "/"));
}

const PUBLIC_EXACT = new Set([
  "/manifest.json",
  // The service worker script. A browser that once registered /sw.js re-fetches
  // it on navigations to look for an update — and treats a redirect (to /login)
  // as "no update", so an old worker with its cache-first rules stayed in
  // charge forever and the desktop kept showing the previous build. The file
  // is public by nature (it is what every visitor already holds).
  "/sw.js",
  // The push-only worker a paired phone registers for notifications
  // (TASK-3704): a browser fetches it for its update check without asking
  // whether it is signed in, like /sw.js.
  "/push-sw.js",
  "/favicon.ico",
  "/favicon.svg",
  "/favicon-32.png",
  // The icons the browser is TOLD about while it has no session: the two
  // `public/manifest.json` declares (the manifest is listed at the top of this
  // set) and the ones the root layout puts in the document head. Gating them
  // did not protect anything — an app icon is the same class of asset as the
  // favicons and the clawbox-* logos below — it only broke the feature the
  // manifest exists for: a browser fetching /icon-192.png to offer "Install
  // page as app" followed the redirect to /login and got a 31-byte HTML body,
  // so the prompt showed no icon, or was refused outright by browsers that
  // require a resolvable 192 px icon first. `curl -f` cannot even see it,
  // because a redirect is not a 4xx.
  //
  // `/apple-touch-icon.png` is listed here too, though the gateway-static list
  // already admits it: that list is the OpenClaw Control UI's own files, and it
  // is also what the catch-all asks before PROXYING a path to the gateway — so
  // leaving our head icon governed by it means renaming the file quietly turns
  // it into an unauthenticated proxy to 127.0.0.1:18789 rather than a 404. The
  // file that declares an icon should own its public status.
  //
  // The drift guard in src/tests/proxy/pwa-icons-public.test.ts derives
  // the whole set from manifest.json and layout.tsx's metadata object, so a new
  // icon cannot be declared without the gate being opened for it.
  "/icon-192.png",
  "/icon-512.png",
  "/favicon-32x32.png",
  "/favicon-16x16.png",
  "/apple-touch-icon.png",
  "/clawbox-crab.png",
  "/clawbox-icon.png",
  "/clawbox-logo.png",
  "/portal/subscribe",
]);

/** `/apps/<id>/…` — see src/lib/app-proxy.ts. The prefix alone, no import: this file pulls nothing of app-proxy.ts's in. */
const APP_PROXY_PREFIX = "/apps/";

function isAppProxyPath(pathname: string): boolean {
  return pathname.startsWith(APP_PROXY_PREFIX) && pathname.length > APP_PROXY_PREFIX.length;
}

/** A navigation (a document, a frame) as opposed to a fetch a document makes — the same test app-proxy.ts makes. */
function isDocumentRequest(headers: Headers): boolean {
  const dest = headers.get("sec-fetch-dest");
  if (dest) return dest === "document" || dest === "iframe" || dest === "frame" || dest === "embed" || dest === "object";
  return (headers.get("accept") ?? "").includes("text/html");
}

/**
 * An owner-only page asked for by a frame: a redirect to the desktop would
 * draw a second desktop inside the app's window, so the frame says why instead.
 */
function ownerOnlyFrame(request: NextRequest): NextResponse | null {
  const dest = request.headers.get("sec-fetch-dest");
  if (dest !== "iframe" && dest !== "frame") return null;
  return new NextResponse(request.method === "HEAD" ? null : OWNER_ONLY_FRAME_PAGE, {
    status: 403,
    headers: {
      "content-type": "text/html; charset=utf-8",
      "cache-control": "no-store",
      "content-security-policy": "default-src 'none'; style-src 'unsafe-inline'",
      "x-content-type-options": "nosniff",
    },
  });
}

const OWNER_ONLY_FRAME_PAGE = `<!doctype html>
<html lang="en"><head><meta charset="utf-8"><title>ClawBox</title>
<style>body{margin:0;min-height:100vh;display:flex;align-items:center;justify-content:center;background:#fff;color:#555;font:14px system-ui,sans-serif}</style></head>
<body><p>Only the box owner can open this.</p></body></html>
`;

/**
 * A request a sandboxed document sent itself, and not a top-level navigation:
 * `Origin: null` is what an opaque origin sends on a form post and a fetch,
 * and a GET navigation sends no Origin at all. Over plain HTTP there is no
 * Sec-Fetch-Dest, so without this a server app's own form post (and an
 * `Accept: text/html` fetch) read as a page and met the session gate. It is
 * let through like the app's other requests (step 2b) — exactly what a POST
 * without that Accept header, or the same POST sent with fetch(), already
 * was. Never when the request says it is a top-level navigation
 * (`Sec-Fetch-Dest: document`, through the tunnel); over plain HTTP nothing
 * says so, and a top-level POST from a sandboxed popup passes too — still
 * nothing the fetch() form of it did not already reach. A visitor's GET, the
 * only thing typing an address sends, still asks them to sign in.
 */
function isOpaqueFrameRequest(headers: Headers): boolean {
  return headers.get("origin") === "null" && headers.get("sec-fetch-dest") !== "document";
}

/**
 * Let a request through to the app proxy with its `Next-Url` kept: Next.js
 * deletes that header before the route handler runs, and the app needs it
 * (APP_PROXY_NEXT_URL_HEADER, src/lib/app-window.ts).
 */
function passToAppProxy(request: NextRequest): NextResponse {
  const nextUrl = request.headers.get("next-url");
  if (nextUrl === null) return NextResponse.next();
  const headers = new Headers(request.headers);
  headers.set(APP_PROXY_NEXT_URL_HEADER, nextUrl);
  return NextResponse.next({ request: { headers } });
}

/**
 * A server app's window navigated itself to a page under `/apps/<id>/`
 * (src/lib/app-window.ts): a document request with no session that is not a
 * top-level navigation — or over plain HTTP, where none says which it is.
 * Answered with the page that asks the desktop around it to open that
 * address again, which carries the owner's cookie. A visitor's tab has no
 * desktop around it and goes on to /login; a top-level navigation through
 * the tunnel (`Sec-Fetch-Dest: document`) gets the plain redirect below.
 * A request that DID carry a session cookie is the desktop's own navigation
 * coming back signed out, so that page goes to /login without asking again.
 */
function appWindowReopen(request: NextRequest, loginUrl: URL, hadSessionCookie: boolean): NextResponse | null {
  if (!isAppProxyPath(request.nextUrl.pathname) || !isDocumentRequest(request.headers)) return null;
  if (request.headers.get("sec-fetch-dest") === "document") return null;
  if (request.method !== "GET" && request.method !== "HEAD") return null;
  const login = `${loginUrl.pathname}${loginUrl.search}`;
  return new NextResponse(request.method === "HEAD" ? null : appReopenPage(login, !hadSessionCookie), {
    status: 401,
    headers: {
      "content-type": "text/html; charset=utf-8",
      "cache-control": "no-store",
      "content-security-policy": APP_REOPEN_PAGE_CSP,
      "x-content-type-options": "nosniff",
      "referrer-policy": "no-referrer",
    },
  });
}

const PUBLIC_LINK_ENTRY_RE = /^\/l\/[a-f0-9]{16}$/;

function isPublicPath(pathname: string, method: string): boolean {
  // Every entry in PUBLIC_EXACT is something a browser READS — a manifest, a
  // service worker, an icon, one public page — so the opening is GET/HEAD, the
  // way `isPublicGatewayAsset` and the public-webapp carve-out below already
  // are. A write to one of these paths happens to 405 today (Next's public/
  // handler and the gateway catch-all both answer GET only), which makes the
  // list safe by accident of what sits behind it rather than by construction.
  if (PUBLIC_EXACT.has(pathname)) return method === "GET" || method === "HEAD";
  // A permanent public link's stable address (src/app/l/[linkId]/route.ts,
  // TASK-2278): visitors hold no session, and it answers only a redirect.
  if (PUBLIC_LINK_ENTRY_RE.test(pathname)) return method === "GET" || method === "HEAD";
  if (PRE_AUTH_API_PATHS.has(pathname)) return true;
  if (isTrialPublicPath(pathname)) return true;
  // `/setup-api/...` also starts with `/setup`, so this must not be a bare
  // prefix test — isWizardPagePath matches on a segment boundary.
  if (isWizardPagePath(pathname) && isBootstrapWindowOpen()) return true;
  // Match each prefix on a path-segment boundary. Bare `startsWith("/setup")`
  // would also match `/setup-api/...` and silently expose every protected
  // setup-api route — that was the original auth-bypass.
  for (const prefix of PUBLIC_PREFIXES) {
    if (prefix.endsWith("/")) {
      if (pathname.startsWith(prefix)) return true;
    } else if (pathname === prefix || pathname.startsWith(prefix + "/")) {
      return true;
    }
  }
  for (const prefix of LOOPBACK_PROXY_PREFIXES) {
    if (pathname === prefix || pathname.startsWith(prefix + "/")) return true;
  }
  return false;
}

function bytesToHex(bytes: Uint8Array): string {
  return Array.from(bytes).map(b => b.toString(16).padStart(2, "0")).join("");
}

/**
 * Verify HMAC-SHA256 session cookie using Web Crypto API (available in Node
 * 22+) and resolve WHO it speaks for (TASK-1256, src/lib/session-identity.ts):
 * the owner, another ClawBox user the registry still lists with the same
 * session version, or — for anything else — nobody.
 */
async function verifySessionCookie(cookie: string, expectedGen: number): Promise<SessionIdentity | null> {
  const secret = process.env.SESSION_SECRET;
  if (!secret) return null;

  const dotIdx = cookie.indexOf(".");
  if (dotIdx < 0) return null;
  const payload = cookie.substring(0, dotIdx);
  const sig = cookie.substring(dotIdx + 1);
  if (!payload || !sig) return null;

  try {
    const key = await crypto.subtle.importKey(
      "raw",
      new TextEncoder().encode(secret),
      { name: "HMAC", hash: "SHA-256" },
      false,
      ["sign"]
    );
    const expected = new Uint8Array(await crypto.subtle.sign("HMAC", key, new TextEncoder().encode(payload)));
    const expectedHex = bytesToHex(expected);

    // Constant-time comparison
    if (sig.length !== expectedHex.length) return null;
    let diff = 0;
    for (let i = 0; i < sig.length; i++) {
      diff |= sig.charCodeAt(i) ^ expectedHex.charCodeAt(i);
    }
    if (diff !== 0) return null;

    // Check expiration
    const decoded = atob(payload.replace(/-/g, "+").replace(/_/g, "/"));
    const data = JSON.parse(decoded);
    if (typeof data !== "object" || data === null) return null;
    if (typeof data.exp !== "number" || data.exp <= Math.floor(Date.now() / 1000)) return null;
    // Reject cookies from before the last password change (session revocation).
    if ((typeof data.gen === "number" ? data.gen : 0) !== expectedGen) return null;
    const facts = readConfigCached();
    return identityFromClaims(data as Record<string, unknown>, ownerUsername(), facts.users, facts.devices);
  } catch {
    return null;
  }
}

/**
 * The answer to a request on a name that is not this box's (step 1a).
 *
 * While the box has no owner it is usually on its own hotspot, where dnsmasq
 * resolves EVERY name to it and a phone's browser lands on whatever the owner
 * typed — so a page navigation goes to the portal, the one address the wizard
 * is advertised on. A redirect leaks nothing: the page that asked cannot read
 * the other origin. Otherwise the refusal is a 403 — JSON with a stable `code`
 * for an API caller, a line naming the box's `.local` address for a person.
 */
function refuseForeignHost(request: NextRequest, pathname: string): NextResponse {
  const accept = request.headers.get("accept") || "";
  const isApi = isSetupApiPath(pathname) || pathname.startsWith("/api/") || accept.includes("application/json");
  const isRead = request.method === "GET" || request.method === "HEAD";
  if (isRead && !isApi && isBootstrapWindowOpen()) {
    return NextResponse.redirect(PORTAL_URL, { status: 302, headers: { "cache-control": "no-store" } });
  }
  if (isApi) {
    return NextResponse.json(
      { error: "ClawBox does not answer on this address", code: "host_not_allowed" },
      { status: 403, headers: { "cache-control": "no-store" } },
    );
  }
  const label = systemHostLabel() ?? "clawbox";
  return new NextResponse(
    `ClawBox does not answer on this address. Open http://${label}.local/ or the box's IP address instead.\n`,
    { status: 403, headers: { "Content-Type": "text/plain; charset=utf-8", "cache-control": "no-store" } },
  );
}

// ─── Proxy (Next's former middleware) ────────────────────────────────────────

export async function proxy(request: NextRequest) {
  const pathname = request.nextUrl.pathname.toLowerCase();

  // 0. Trailing slashes. Next used to canonicalise them itself before
  // anything here ran; `skipTrailingSlashRedirect` in next.config.ts switches
  // that off so `/apps/<id>/` — an app's base path, which a Vite dev server
  // insists on with the slash — reaches the proxy as typed, which makes this
  // block the ONLY canonicaliser the box has. It runs both ways, and the two
  // rules are written so no path can be moved by both:
  //   - a page path LOSES a trailing slash — never a proxied app's under
  //     /apps/<id>/ (src/lib/app-proxy.ts), and never an API path, which the
  //     gates below judge as typed (a `/setup-api/gateway/` must not dodge
  //     the exact-match list by way of a redirect);
  //   - an app's base path `/apps/<id>` GAINS one.
  {
    const raw = request.nextUrl.pathname;
    // The OTHER half of the pair, and the reason /apps/<id>/ is exempt from
    // the strip below: `/apps/<id>` is an app's BASE PATH and has to CARRY
    // the slash. Without it the document's relative links resolve one level
    // up (`./assets/x.js` → `/assets/x.js`, off the proxy altogether) and a
    // Vite build answers its own "did you mean /apps/<id>/?" 404, which the
    // owner saw as a bare page of upstream text. Only the base path is moved
    // — anything with a segment after the id is a request the app answers as
    // typed — so this cannot loop with the strip, which skips every
    // /apps/<id>/… path.
    // The same base path under a window's app token (`/apps/<id>/~s/<token>`,
    // step 2b) is moved the same way.
    if (isAppProxyPath(raw) && !raw.endsWith("/") && (!raw.slice(APP_PROXY_PREFIX.length).includes("/") || splitAppTokenPath(raw)?.rest === "")) {
      const url = new URL(request.url);
      url.pathname = `${url.pathname}/`;
      return NextResponse.redirect(url, {
        status: 308,
        headers: { "cache-control": "no-store" },
      });
    }
    if (raw.length > 1 && raw.endsWith("/") && !isAppProxyPath(raw) && !raw.startsWith("/setup-api/") && !raw.startsWith("/api/") && !raw.startsWith("/_next/")) {
      // A PLAIN `URL`, never `request.nextUrl.clone()`: `NextURL` records the
      // trailing slash in a `trailingSlash` flag when it parses the URL, its
      // `pathname` setter writes the pathname and leaves that flag set, and
      // `href`/`toString()` — what `NextResponse.redirect` serialises — re-add
      // the slash from the flag. The Location therefore came back as the path
      // being redirected AWAY from, i.e. an infinite 308 loop on every page
      // path typed with a slash. A plain `URL` carries no such flag.
      const url = new URL(request.url);
      url.pathname = url.pathname.replace(/\/+$/, "") || "/";
      // `no-store`, because a 308 is cacheable by default (RFC 7538 §3) and
      // browsers treat a permanent redirect as durable. Both shipped boxes
      // served `/setup/ → /setup/` as a PERMANENT redirect, so a browser that
      // cached it replays the loop without asking the box and the fix reads as
      // "did not work". An uncacheable canonical redirect costs one request and
      // takes the whole class away.
      return NextResponse.redirect(url, {
        status: 308,
        headers: { "cache-control": "no-store" },
      });
    }
  }

  // 1. Captive portal detection
  if (REDIRECT_PATHS.has(pathname)) {
    return NextResponse.redirect(PORTAL_URL, 302);
  }
  if (APPLE_PATHS.has(pathname)) {
    return new NextResponse(
      "<!DOCTYPE html><HTML><HEAD><TITLE>ClawBox Setup</TITLE></HEAD><BODY>Please complete setup.</BODY></HTML>",
      { status: 200, headers: { "Content-Type": "text/html" } }
    );
  }

  // 1a. The Host allow-list (src/lib/host-allowlist.ts). A name that is not
  // one of this box's own — `intranet` from a hostile DHCP search domain, a
  // rebinding record — would give a page served on that name the owner's
  // host-only, SameSite=Lax session on top-level navigations and same-origin
  // reads of everything below. So nothing below this line answers such a name,
  // public paths included. It sits AFTER the captive-portal probes, which a
  // phone on the hotspot sends under Google's, Apple's or Microsoft's name.
  // The tunnel is admitted by CF-Connecting-IP, which only survives
  // scripts/proxy-peer.js on a loopback peer.
  //
  // The Host HEADER is what is judged, never `request.url`: behind the
  // standalone server the URL's host is not the one the browser typed, and
  // `nextUrl.host` additionally honours X-Forwarded-Host, which on this box
  // is a header the client writes (there is no reverse proxy in front of
  // :80). It is used only when the header is absent altogether — impossible
  // from an HTTP/1.1 client, and a failure direction that must not 403 the
  // whole box if some internal caller ever arrives without one.
  {
    const hostHeader = request.headers.get("host") ?? request.nextUrl.host;
    if (!isAllowedHostHeader(hostHeader) && !isTunnelRequest(request.headers)) {
      return refuseForeignHost(request, pathname);
    }
  }

  // 1b. Gateway paths on a Hermes device.
  //
  // next.config.ts rewrites /api/*, /assets/* and the two gateway favicons to
  // the OpenClaw gateway at 127.0.0.1:18789. On the Hermes SKU that gateway is
  // disabled+masked, so every one of those requests 502s. The rewrites can't be
  // made conditional there: they are compiled into routes-manifest.json at
  // BUILD time, install.sh builds via `su - clawbox` (which drops
  // CLAWBOX_EDITION) and before the edition lock is baked — a build-time gate
  // would evaluate on the wrong value. Middleware runs before beforeFiles
  // rewrites (verified on-device: /api/zzz answered 401 from here, never the
  // gateway), always sees the current edition, and survives a stale build.
  //
  // ClawBox owns these paths only as gateway proxies: src/app/api/[...path],
  // src/app/assets/[...path] and the two favicon route handlers all forward to
  // 127.0.0.1:18789 via proxyGatewayRequest(). They replaced the next.config.ts
  // rewrites (which added x-forwarded-* headers OpenClaw 2 refuses), and this
  // gate still runs ahead of them, so a Hermes box answers 404 as before.
  if (isGatewayOnlyPath(pathname) && readEdition() === "hermes") {
    if (pathname.startsWith("/api/")) {
      return NextResponse.json({ error: "Not found" }, { status: 404 });
    }
    return new NextResponse("Not found", { status: 404, headers: { "Content-Type": "text/plain" } });
  }

  // 2. Public paths — no auth needed.
  //
  // The RAW path, not the lower-cased `pathname`: this gate decides, but the
  // ROUTER routes the original string. `/Login` folded into PUBLIC_EXACT here
  // and was then routed as `/Login`, which matches no page — so it fell to the
  // gateway catch-all and was answered, unauthenticated, with the token-
  // bearing SPA shell. Same for `/Manifest.json` and `/SW.JS`. Any gate must
  // decide on the string the router will actually use.
  if (isPublicPath(request.nextUrl.pathname, request.method)) {
    // The plans page is one big offer: the Android app gets the desktop instead (src/lib/clawbox-app.ts).
    if (request.nextUrl.pathname === "/portal/subscribe" && isClawBoxAppAgent(request.headers.get("user-agent"))) {
      return NextResponse.redirect(new URL("/", request.url), { headers: { "cache-control": "no-store" } });
    }
    return NextResponse.next();
  }

  // 2b. A project's own server under /apps/<id>/ (src/lib/app-proxy.ts).
  // Every DOCUMENT there still needs the session — the session gate below
  // judges it like any page. But the document is served under a CSP sandbox
  // that gives it an opaque origin, so the requests it then makes for its
  // assets, its own API and its forms (isOpaqueFrameRequest) carry no cookie
  // at all. They carry the app token instead (scripts/app-proxy-token.js):
  // the proxy answers the signed-in document with a redirect to
  // `/apps/<id>/~s/<token>/…`, and everything the document asks for is under
  // that path. A request with a valid token for THIS app passes; one without
  // goes to the session gate when it brings a valid cookie, and is refused
  // when it brings neither — whoever sent it and from wherever, the tunnel and
  // loopback included; a fetch with a stale cookie gets that same 401, never
  // the login page. A page the frame navigates to with a stale token is
  // reopened by the desktop, which carries the cookie (appWindowReopen, step 5).
  if (isAppProxyPath(request.nextUrl.pathname)) {
    const tokenPath = splitAppTokenPath(request.nextUrl.pathname);
    const subRequest = !isDocumentRequest(request.headers) || isOpaqueFrameRequest(request.headers);
    if (subRequest || tokenPath) {
      const ownerOnly = () => NextResponse.json(
        { error: "Only the box owner can open this.", code: "owner_only" },
        { status: 403, headers: { "cache-control": "no-store" } },
      );
      // An organisation box's member of staff has no apps (src/lib/org-mode.ts):
      // a request that carries THEIR cookie is refused.
      const appCookie = request.cookies.get("clawbox_session")?.value;
      if (appCookie && readConfigCached().orgMode) {
        const who = await verifySessionCookie(appCookie, currentSessionGeneration());
        if (who && !who.isOwner) return ownerOnly();
      }
      if (tokenPath) {
        const who = verifyAppToken(tokenPath.token, {
          secret: process.env.SESSION_SECRET,
          appId: tokenPath.id,
          sessionGen: currentSessionGeneration(),
          owner: ownerUsername(),
          users: readConfigCached().users,
          devices: readConfigCached().devices,
        });
        if (who && !who.isOwner && readConfigCached().orgMode) return ownerOnly();
        if (who) return passToAppProxy(request);
      }
      if (subRequest && !(appCookie && (await verifySessionCookie(appCookie, currentSessionGeneration())))) {
        return NextResponse.json(
          { error: "Open this app from the ClawBox desktop.", code: "app_auth_required" },
          { status: 401, headers: { "cache-control": "no-store" } },
        );
      }
    }
  }

  // 2a. The Control UI's own static files — /assets, /themes, /fonts,
  // /provider-icons and friends — which the browser fetches credential-less
  // because the gateway marks its stylesheets `crossorigin`. See
  // src/lib/gateway-static.ts. This sits AFTER the Hermes gate above, so a
  // Hermes box still answers 404 rather than proxying to a masked gateway.
  //
  // The RAW path, never the lower-cased `pathname` above. Those are two
  // different strings, and routing uses the raw one: `/ASSETS/x.css` lower-cases
  // into the allow-list here, but no /assets route matches the real path, so it
  // fell through to the catch-all — which answered an UNAUTHENTICATED caller
  // with the SPA shell, and that shell carries the injected gateway auth token.
  // One case-folded character was a full gateway credential, on the open
  // internet through the tunnel. Any gate must decide on the string the router
  // will actually use.
  if (isPublicGatewayAsset(request.nextUrl.pathname, request.method)) {
    return NextResponse.next();
  }

  // 3. If no session secret configured, auth is not active (pre-setup)
  if (!process.env.SESSION_SECRET) {
    return isAppProxyPath(request.nextUrl.pathname) ? passToAppProxy(request) : NextResponse.next();
  }

  // 3a. First-boot bootstrap — production-server.js always provisions
  // SESSION_SECRET so the env-var short-circuit above never fires in real
  // deployments. While the device has no owner credential the wizard runs
  // without a session cookie, so the handful of routes steps 1-3 need are let
  // through; everything else falls to the session / MCP-bearer checks below.
  //
  // Two changes from the old gate, both load-bearing (TASK-443):
  //   - ALLOW-list, not deny-list. The default is now 401.
  //   - keyed on `password_configured`, not `setup_complete`. A box that has a
  //     password but an unfinished wizard is a box with an owner.
  if (isSetupApiPath(pathname) && isBootstrapWindowOpen()) {
    if (isBootstrapAllowedPath(pathname)) {
      return NextResponse.next();
    }
  }

  // 3b. Trusted-test-environment escape hatch for the e2e-install harness.
  // Scoped to /setup-api/* and the wizard page — every other page request
  // still goes through the normal /login redirect so the login-round-trip
  // spec can verify it. The harness drives the wizard past the password step
  // over plain HTTP with no cookie jar, which the session gate on /setup
  // would otherwise stop.
  // Mirrors the convention src/lib/network.ts uses to skip hardware-only
  // nmcli paths; both are gated on the flag install.sh writes when it
  // boots under CLAWBOX_TEST_MODE.
  if (
    process.env.CLAWBOX_TEST_MODE === "1"
    && (isSetupApiPath(pathname) || isWizardPagePath(pathname))
  ) {
    return NextResponse.next();
  }

  // 3c. MCP server bearer-token bypass. The ClawBox MCP runs as a stdio
  // subprocess of openclaw (mcp/clawbox-mcp.ts) and has no session
  // cookie, so every /setup-api/* fetch it makes would be 307'd to
  // /login without this carve-out — POSTs surface as 405, GETs return
  // HTML that JSON.parse chokes on. Mirrors the local-ai-proxy pattern:
  // service-to-service auth via a per-install bearer (see
  // src/lib/mcp-token.ts), scoped to /setup-api/* only so the dashboard
  // and login flow still go through the normal session gate.
  if (isSetupApiPath(pathname)) {
    const authHeader = request.headers.get("authorization");
    if (authHeader && verifyMcpBearer(authHeader)) {
      return NextResponse.next();
    }
  }

  // 4. Check session cookie
  const sessionCookie = request.cookies.get("clawbox_session")?.value;
  const identity = sessionCookie ? await verifySessionCookie(sessionCookie, currentSessionGeneration()) : null;
  if (identity) {
    // 4a. An update owns the box: send desktop navigations to the updating page.
    //
    // Not decoration. `updateClawBoxAndReboot` runs `git reset --hard` and
    // `git clean -fd` over the project while the desktop is still on screen,
    // and every app on it can write through /setup-api — so a window left open
    // can save into a tree that is being rewritten underneath it.
    //
    // Only top-level PAGE navigations are redirected. /setup-api/* is left
    // alone on purpose: the updating page itself polls the status route, and an
    // API surface answering a redirect with HTML is the defect #304 fixed.
    // Placed after the session check so an unauthenticated visitor still gets
    // the login page rather than a page whose only content needs a session.
    const updateInProgress = readConfigCached().updateInProgress;
    if (isDesktopPagePath(pathname) && updateInProgress) {
      return NextResponse.redirect(new URL(UPDATING_PAGE, request.url));
    }
    // A desktop that was ALREADY OPEN when the update began never navigates, so
    // the redirect above never fires for it — it sat on the desktop until the
    // rebuild stopped the web server under it, and the owner had to reload by
    // hand to reach the page built for this. The lock is read here anyway, so
    // say so on the way past: /setup-api is deliberately never redirected (an
    // API answering a navigation redirect with HTML is defect #304), but a
    // HEADER costs nothing and carries the same fact on requests the desktop is
    // already making. src/app/page.tsx turns it into the navigation.
    // 4a'. A ClawBox user who is not the owner gets the owner's desktop except
    // the owner's chat, secrets in clear and the owner's account —
    // src/lib/non-owner-scope.ts, which names those exceptions. A 403 rather
    // than the 401 below: the session is fine, and the desktop reads a 401 as
    // "signed out" and sends the person back to /login. The RAW path, for the
    // same reason as step 2. A page is answered with the desktop instead of the
    // JSON, carrying the notice the desktop turns into "only the owner can open
    // that" — `requestIntent`, not `isDocumentRequest`, because the box is
    // reached over plain HTTP, where browsers send no Sec-Fetch-Dest at all.
    // The owner's "Share OpenClaw with all users" switch rides in from the same
    // cached config.json read, so turning it off holds from the next request —
    // and so does `org_mode` (src/lib/org-mode.ts), which narrows a user to
    // Chat, Files and their own Settings on an organisation box.
    if (!identity.isOwner) {
      const verdict = nonOwnerVerdict({
        pathname: request.nextUrl.pathname,
        method: request.method,
        searchParams: request.nextUrl.searchParams,
        intent: requestIntent(request.headers),
        username: identity.username,
        openclawShared: readConfigCached().openclawShared,
        orgMode: readConfigCached().orgMode,
      });
      if (verdict === "redirect-home") {
        const framed = ownerOnlyFrame(request);
        if (framed) return framed;
        return NextResponse.redirect(new URL(NON_OWNER_HOME, request.url), {
          status: 307,
          headers: { "cache-control": "no-store" },
        });
      }
      if (verdict === "deny") {
        return NextResponse.json(
          { error: "Only the box owner can open this.", code: "owner_only" },
          { status: 403, headers: { "cache-control": "no-store" } },
        );
      }
    }
    // An app request on the cookie keeps its Next-Url, as on the token (step 2b).
    const res = isAppProxyPath(request.nextUrl.pathname) ? passToAppProxy(request) : NextResponse.next();
    if (updateInProgress && isSetupApiPath(pathname)) {
      res.headers.set(UPDATE_LOCK_HEADER, "1");
    }
    return res;
  }

  // 4b. No session — but a webapp the owner marked public (InstalledMeta
  // `public: true`) is served read-only so it can be shared over the tunnel.
  // GET on this one path only, judged per app id from the cached config read:
  // it never opens another app, the POST create/update surface, or anything
  // else. Sits after the session checks so authenticated traffic never pays
  // for it, and after the setup gate so a pre-setup box shares nothing.
  if (request.method === "GET" && pathname === "/setup-api/webapps") {
    const app = request.nextUrl.searchParams.get("app");
    if (app && readConfigCached().publicWebapps.has(app)) {
      return NextResponse.next();
    }
  }

  // 4c. No session — the box's UI language, and nothing else: the ONE
  // preference read /login's I18nProvider makes before anyone has signed in
  // (UI_LANGUAGE_READ, src/lib/ui-language-read.ts — the provider sends it and
  // the preferences route answers it from the same object, so the three
  // cannot disagree about what an anonymous caller is told). The RAW path and
  // the raw query, byte for byte: the router routes the original string, and
  // an exact match is what keeps this from being a prefix. Anything wider —
  // `keys=ui_language,ui_user_name`, `all=1`, a POST — is not this request
  // and stays behind the session.
  if (
    request.method === "GET"
    && request.nextUrl.pathname === UI_LANGUAGE_READ.pathname
    && request.nextUrl.search === UI_LANGUAGE_READ.search
  ) {
    return NextResponse.next();
  }

  // 5. Auth failed — choose a JSON 401 or an HTML login redirect.
  //
  // Everything under /setup-api/* (and /api/*) is an API surface consumed by
  // fetch()/XHR that parses the body as JSON. A raw fetch() sends
  // `Accept: */*`, so the old `accept.includes("application/json")` gate missed
  // it and fell through to the login *redirect* — whose HTML body then made the
  // caller's `.json()` throw on an expired session. #231/#303 patched this one
  // caller at a time; return a JSON 401 for the whole prefix instead so every
  // caller (~30 across ~15 files) gets a structured 401 it can detect, with no
  // client changes (#304).
  //
  // Deliberate trade-off: a few /setup-api/* routes are loaded by direct
  // browser navigation/embedding (webapps?app= iframes, apps/icon/[appId]
  // <img>, file downloads) rather than fetch(), and now get a 401 too instead
  // of a login page. That's fine — a login page rendered inside an <img> or a
  // download stream is useless anyway, and the desktop shell drives the real
  // re-login. Genuine top-level page navigations (no /setup-api/ or /api/
  // prefix) still redirect below.
  //
  // The 401 is MARKED as the session gate's (src/lib/session-expiry.ts): a few
  // routes answer 401 for a wrong current password or a refused key, and only
  // this one means the page is signed out and must go to /login.
  const loginUrl = new URL("/login", request.url);
  loginUrl.searchParams.set("redirect", request.nextUrl.pathname);

  // 5a. A server app's window navigating itself has no cookie to send — the
  // desktop around it reopens the page with its own (src/lib/app-window.ts).
  const reopen = appWindowReopen(request, loginUrl, !!sessionCookie);
  if (reopen) return reopen;

  const accept = request.headers.get("accept") || "";
  if (
    isSetupApiPath(pathname) ||
    pathname.startsWith("/api/") ||
    accept.includes("application/json")
  ) {
    return NextResponse.json({ error: "Authentication required" }, { status: 401, headers: sessionExpiredHeaders() });
  }

  return NextResponse.redirect(loginUrl);
}

export const config = {
  matcher: [
    // Every path but Next's own build output. `fonts/` and `images/` used to be
    // skipped here too, which meant this file never ran for them at all: a
    // request for `/fonts/nope` or `/images/nope` — nothing under either name
    // exists on the box (there is no public/images/ tree) — went straight to
    // the gateway catch-all and was answered with the Control UI shell rather
    // than the session gate. Both trees go through the pipeline now: the real
    // font files are let in credential-less by step 2a (GET/HEAD + a static
    // extension, the same gate the Control UI's own `crossorigin` font loads
    // already rely on, and ahead of the SESSION_SECRET, bootstrap and session
    // steps so the captive-portal wizard and the /updating page keep their
    // fonts), and anything else under them reaches /login like any other
    // unknown page. Nothing before 2a looks at a /fonts/ path: the trailing-
    // slash canonicaliser, the captive-portal probe URLs, the Hermes gate
    // (/api, /assets, the two favicons) and the update lock (desktop pages,
    // after the session check) all leave it alone. The cost is one mtime-cached
    // config read per font request, which /login already pays.
    //
    // The two upload addresses are the exception: a body that can pass the
    // 10 MB Next keeps of it here (eight digits of Content-Length, or none
    // declared) goes straight to the route, which runs `proxy` itself
    // (src/lib/behind-proxy.ts). Exactly these paths, and never one whose route
    // does not export every method through `behindProxy`.
    "/((?!_next/static|_next/image|setup-api/files$|setup-api/chat/attachments$).*)",
    {
      source: "/(setup-api/files|setup-api/chat/attachments)",
      missing: [
        { type: "header", key: "content-length", value: "\\d{8,}" },
        { type: "header", key: "transfer-encoding" },
      ],
    },
  ],
  // No `runtime` key: Next 16's proxy (the file convention that replaced
  // middleware) always runs on the Node.js runtime and refuses the option. This
  // file needs Node all the same — it reads data/config.json (fs) to know
  // whether the setup wizard has finished, which the Edge runtime cannot do.
};
