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

/**
 * The sandbox every proxied response is served under — everything but
 * allow-same-origin — and no `<base>` on another site: it would resolve the
 * window's tokened `/apps/<id>/~s/<token>/…` references there. `'self'` is
 * the document URL's origin (CSP3's self-origin), not the sandbox's opaque
 * one, so an app's own `<base href="/…">` still applies.
 */
export const APP_PROXY_CSP = "sandbox allow-scripts allow-forms allow-popups allow-popups-to-escape-sandbox allow-modals allow-downloads allow-pointer-lock allow-orientation-lock; base-uri 'self'";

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
// themselves — all but one that climbs out of the app's root folder
// (`../<id>/api` from `/apps/<id>/`), which the rewrite resolves against the
// app's own base instead; an app built for its base path also writes `/apps/<id>/…`
// absolutely (Next.js `basePath`, Vite `base`), and the proxy rewrites those
// references in the app's code — HTML, scripts, styles, SVG, the RSC payload
// — and its headers (`Location`, `Link`): a path, or a URL on the box's own
// host, never one inside another site's URL. Never in its API's data (JSON,
// plain text, an event stream): a path the client saved back would keep a
// token that runs out. The app never sees the token: the proxy strips it on
// the way in.

/** The types a window's answer is rewritten in: the app's markup and code, never its data. */
const APP_REWRITABLE_TYPES = new Set([
  "text/html",
  "application/xhtml+xml",
  "text/css",
  "text/javascript",
  "application/javascript",
  "application/x-javascript",
  "application/ecmascript",
  "text/ecmascript",
  "text/x-component",
  "image/svg+xml",
  "application/manifest+json",
]);

export function isAppRewritableType(contentType: string | null): boolean {
  return APP_REWRITABLE_TYPES.has((contentType ?? "").split(";")[0].trim().toLowerCase());
}

/** The RSC payload: rewritten row by row (rewriteFlightStream), never as plain text. */
export function isFlightType(contentType: string | null): boolean {
  return (contentType ?? "").split(";")[0].trim().toLowerCase() === "text/x-component";
}

/**
 * Whose a reference in code (a script, JSON, an RSC row) is, read back from it
 * to the real start of the URL it is part of: the quote that opens the string
 * it sits in, a `<` or `>` of markup a script writes, or the start of the
 * text. Not `(`, `'`, `,`, `=` or white space: a URL can hold each of them,
 * and a browser drops a tab or newline from one. No further than this either:
 * a reference with no start this close before it is left alone. A page, a
 * stylesheet and a header are not read back but parsed (markupScanner,
 * cssScanner, rewriteAppHeader): there a quote or a `>` can sit inside
 * another site's URL.
 */
const URL_SCAN = 2048;
/** A special scheme (a browser reads `https:host/…` as that host), or a `//` that does not sit inside a path (browsers read `\` as `/`). */
const ABSOLUTE_LEAD = /(?:^|[^a-z0-9+.-])(?:https?|wss?|ftp|file):|(?:^|[^\w.~%@/\\-])[/\\]{2}/i;
/** `[scheme:]//<host>`, all the URL there is before the reference: an absolute URL whose path is the app's. */
const ORIGIN_LEAD = /^(?:([a-z][a-z0-9+.-]*):)?[/\\]{2}([^/\\?#@]+)$/i;

/** A `"` no backslash escapes: one that opens or closes a string, not one inside it. */
function unescapedQuote(text: string, i: number): boolean {
  if (text[i] !== '"') return false;
  let n = 0;
  while (i - n > 0 && text[i - n - 1] === "\\") n++;
  return n % 2 === 0;
}

/**
 * The text a reference in code follows in its URL, read back to the URL's
 * start (see URL_SCAN); null when no start is that close. `json`: the text is
 * JSON (an RSC row), where only a quote starts a URL — a `<` there can be
 * part of one.
 */
function codeLead(text: string, at: number, json: boolean): string | null {
  let start = at;
  while (start > 0 && at - start < URL_SCAN) {
    const c = text[start - 1];
    if (unescapedQuote(text, start - 1) || (!json && (c === "<" || c === ">"))) break;
    start--;
  }
  return at - start >= URL_SCAN ? null : text.slice(start, at);
}

/**
 * Is a reference whose URL has `lead` before it the box's own: a path, or an
 * absolute URL on the box's origin (`origin`, `<scheme>://<host>` as the
 * browser addressed it; a scheme-less `//<host>` too)? Never one inside
 * another site's URL — its path or a query handing the path on — which would
 * give that site the token. In doubt it is not: a reference left alone is a
 * 401, a token handed out is a hole. Read as the browser reads a URL, without
 * the tabs and newlines it drops (`ht<tab>tps:`).
 */
function boxLead(lead: string, origin: string): boolean {
  const url = lead.replace(/[\t\n\r]/g, "");
  if (!ABSOLUTE_LEAD.test(`${url}/`)) return true;
  const m = ORIGIN_LEAD.exec(url);
  const box = /^([a-z][a-z0-9+.-]*):\/\/([^/]+)$/i.exec(origin);
  if (!m || !box || m[2].toLowerCase() !== box[2].toLowerCase()) return false;
  return m[1] === undefined || m[1].toLowerCase() === box[1].toLowerCase();
}

/**
 * The lead of a reference whose URL start was parsed (a page, a stylesheet, a
 * header) as the browser reads it: a quote written as a character reference
 * (React's `url(&quot;…&quot;)`) is a quote; any other reference or escape
 * (`&#47;`, CSS's `\2f`) is a character this does not decode — null, so in
 * doubt not the box's.
 */
function parsedLead(lead: string): string | null {
  const plain = lead.replace(/&(?:quot|apos|#0*3[49]|#x0*2[27]);/gi, "'");
  return /[&\\]/.test(plain) ? null : plain;
}

const FLIGHT_PUSH = "self.__next_f.push(";
const HTML_SPACE = /[\t\n\f\r ]/;

/**
 * Where the URL a reference in a stylesheet sits in starts, read forward the
 * way the browser tokenizes CSS: a `url(…)` holds one from its first
 * character, and so does a string (`@import "…"`, `image-set("…")`); a
 * comment and the rules themselves hold none. However long the text before it
 * is, and whatever URL ends right before it (`url(…),url(/apps/<id>/…)`).
 */
function cssScanner() {
  // 0 rules, 1 a comment, 2 a string, 3 `url(` before its URL, 4 an unquoted URL, 5 the rest of a `url(…)` (or a bad one).
  let state = 0;
  let quote = "";
  let name = "";
  let prev = "";
  let escaped = false;
  // The escaped character was a CR: an LF right after it is the same newline (CSS reads a CRLF as one), escaped too.
  let escapedCr = false;
  let start = -1;
  return {
    /** The absolute offset of the string or `url(…)` the position read to is in; -1 when it is in neither. */
    start: () => (state === 2 || state === 4 ? start : -1),
    step(c: string, pos: number): void {
      if (escapedCr) {
        escapedCr = false;
        if (c === "\n") { prev = ""; return; }
      }
      if (escaped) {
        escaped = false;
        escapedCr = c === "\r";
        prev = "";
        return;
      }
      switch (state) {
        case 0:
          if (c === "*" && prev === "/") { state = 1; c = ""; break; }
          if (c === '"' || c === "'") { state = 2; quote = c; start = pos + 1; }
          else if (c === "(" && name === "url") state = 3;
          else if (c === "\\") escaped = true;
          name = /[\w-]/.test(c) ? (name + c.toLowerCase()).slice(-4) : "";
          break;
        case 1:
          if (c === "/" && prev === "*") { state = 0; c = ""; }
          break;
        case 2:
          if (c === "\\") escaped = true;
          else if (c === quote || c === "\n" || c === "\r" || c === "\f") state = 0;
          break;
        case 3:
          if (c === '"' || c === "'") { state = 2; quote = c; start = pos + 1; }
          else if (c === ")") state = 0;
          else if (!HTML_SPACE.test(c)) { state = 4; start = pos; escaped = c === "\\"; }
          break;
        default:
          if (c === "\\") escaped = true;
          else if (c === ")") state = 0;
          else if (/[\t\n\f\r "'(]/.test(c)) state = 5;
      }
      prev = c;
    },
  };
}

/** The elements whose content is text up to their own end tag: none of it is markup. */
const RAW_TEXT = new Set(["script", "style", "textarea", "title", "xmp", "iframe", "noembed", "noframes", "noscript", "plaintext"]);
/** What markupScanner's `start()` says of a script's code: read back there (codeLead). */
const IN_SCRIPT = -2;

/**
 * Where the URL a reference in a page (HTML, SVG) sits in starts, read forward
 * the way the browser tokenizes the page — never back from the reference,
 * where a quote can sit inside another site's URL
 * (`<img src='https://cdn.example/"/apps/<id>/…'>`): an attribute's value
 * from its first character (`srcset`: each candidate's URL; `style`: as a
 * stylesheet, but from its first character again after a `&` — the browser
 * decodes a character reference before the stylesheet is read, and
 * `url(&quot;https://cdn.example/a),url(/apps/<id>/…&quot;)` is one string,
 * that site's), a `<style>` as a stylesheet, a `<script>` as code. Text, a
 * comment or the inside of a tag holds none. It also tells the RSC rows a
 * Next.js page inlines (`<script>self.__next_f.push(…)`) from text, or a
 * comment, that only looks like them (pushAt); those rows are
 * rewriteInlineFlightStream's.
 */
function markupScanner(xml = false) {
  // 0 text, 1 `<`, 2 `</`, 3 a tag's name, 4 before an attribute, 5 its name, 6 after it, 7 before its value,
  // 8 the value, 9 a bogus comment (`<!x`, `<?x`), 10 `<!`, 11 `<!-`, 12 a comment, 13 raw text.
  let state = 0;
  let tag = "";
  let endTag = false;
  let attr = "";
  let quote = "";
  let valueStart = -1;
  let css: ReturnType<typeof cssScanner> | null = null;
  // A `style` value has had a `&` so far: a character reference the stylesheet's tokens are read without.
  let styleRef = false;
  // A srcset value: -1 none, 0 between candidates, 1 in a candidate's URL, 2 in its descriptors.
  let srcset = -1;
  let srcStart = -1;
  let srcLast = "";
  let raw = "";
  let rawStart = -1;
  let rawEnd = "";
  // How much of FLIGHT_PUSH a script's content starts with; -1 when it does not.
  let push = -1;
  let comment = "";
  let commentLength = 0;
  // The tag so far ends in `/`: `<x/>` closes itself in XML (an XHTML or SVG document).
  let slash = false;
  // An HTML page has opened an `<svg>`/`<math>`, where a `<style>` or `<script>` is no raw text, as in XML. Never
  // undone: the browser can ignore a `</svg>` (in its `<foreignObject>`) or keep one out of sight (after `<title/>`).
  let foreign = false;
  // A `<style>` or `<script>` there has had a `&` (a character reference the browser decodes) or a `<` (markup) so far:
  // where a URL in it starts is not read here — none is the box's.
  let rawDoubt: boolean | null = null;
  // There, the `<`s so far outside a CDATA section (`<![CDATA[…]]>`, text either way), the text since the last one, and
  // the end of the section it is in (null: none). A `<` other than the end tag's, or a section open at it, may be markup
  // that ends the element elsewhere (or a `</style` inside another site's URL): from there on where anything is in the
  // page is not known — no URL starts, and no script, for the rest of it (`lost`). A `&` alone leaves the end tag where it is.
  let rawLt = 0;
  let rawOpen = "";
  let cdataEnd: string | null = null;
  let lost = false;
  const endOfTag = (pos: number) => {
    if (!xml && !endTag && (tag === "svg" || tag === "math")) foreign = true;
    if (endTag || !RAW_TEXT.has(tag) || (xml && slash)) { state = 0; return; }
    state = 13;
    raw = tag;
    rawStart = pos + 1;
    rawEnd = "";
    push = tag === "script" ? 0 : -1;
    css = tag === "style" ? cssScanner() : null;
    rawDoubt = xml || foreign ? false : null;
    rawLt = 0;
    rawOpen = "";
    cdataEnd = null;
  };
  const step = (c: string, pos: number): void => {
    for (;;) {
      switch (state) {
        case 0:
          if (c === "<") state = 1;
          return;
        case 1:
          if (c === "!") state = 10;
          else if (c === "/") state = 2;
          else if (/[a-z]/i.test(c)) { state = 3; tag = c.toLowerCase(); endTag = false; slash = false; }
          else if (c === "?") state = 9;
          else { state = 0; continue; }
          return;
        case 2:
          if (/[a-z]/i.test(c)) { state = 3; tag = c.toLowerCase(); endTag = true; slash = false; }
          else state = c === ">" ? 0 : 9;
          return;
        case 3:
          if (HTML_SPACE.test(c) || c === "/") { state = 4; slash = c === "/"; }
          else if (c === ">") endOfTag(pos);
          else tag += c.toLowerCase();
          return;
        case 4:
          if (c === ">") endOfTag(pos);
          else if (!HTML_SPACE.test(c) && c !== "/") { state = 5; attr = c.toLowerCase(); }
          slash = c === "/";
          return;
        case 5:
          if (HTML_SPACE.test(c)) state = 6;
          else if (c === "/") { state = 4; slash = true; }
          else if (c === "=") state = 7;
          else if (c === ">") endOfTag(pos);
          else attr += c.toLowerCase();
          return;
        case 6:
          if (HTML_SPACE.test(c)) return;
          if (c === "=") { state = 7; return; }
          state = 4;
          continue;
        case 7:
          if (HTML_SPACE.test(c)) return;
          if (c === ">") { endOfTag(pos); return; }
          state = 8;
          quote = c === '"' || c === "'" ? c : "";
          valueStart = quote ? pos + 1 : pos;
          css = attr === "style" ? cssScanner() : null;
          styleRef = false;
          srcset = attr === "srcset" || attr === "imagesrcset" ? 0 : -1;
          if (quote) return;
          continue;
        case 8:
          if (quote ? c === quote : HTML_SPACE.test(c) || c === ">") {
            css = null;
            srcset = -1;
            if (c === ">") endOfTag(pos);
            else state = 4;
          } else if (css) {
            if (c === "&") styleRef = true;
            css.step(c, pos);
          } else if (srcset === 0) {
            if (!HTML_SPACE.test(c) && c !== ",") { srcset = 1; srcStart = pos; srcLast = c; }
          } else if (srcset === 1) {
            // A URL ends at white space; one that ends in a comma has no descriptors.
            if (HTML_SPACE.test(c)) srcset = srcLast === "," ? 0 : 2;
            else srcLast = c;
          } else if (srcset === 2 && c === ",") srcset = 0;
          return;
        case 9:
          if (c === ">") state = 0;
          return;
        case 10:
        case 11:
          if (c === "-") {
            if (state === 11) { comment = ""; commentLength = 0; }
            state = state === 10 ? 11 : 12;
            return;
          }
          state = 9;
          continue;
        case 12:
          // `-->`, `--!>`, and the abrupt `<!-->` and `<!--->`.
          if (c === ">" && (commentLength === 0 || (commentLength === 1 && comment === "-") || comment.endsWith("--") || comment.endsWith("--!"))) state = 0;
          else { comment = (comment + c).slice(-3); commentLength++; }
          return;
        default:
          if (push >= 0 && push < FLIGHT_PUSH.length) push = c === FLIGHT_PUSH[push] ? push + 1 : -1;
          css?.step(c, pos);
          if (rawDoubt === false && (c === "&" || c === "<")) rawDoubt = true;
          if (rawDoubt !== null) {
            // A `<` before anything but a letter, `!`, `/` or `?` (`i < 3`) is text to the browser either way.
            if (cdataEnd === null && rawOpen === "<" && !/[a-z!/?]/i.test(c)) { rawLt--; rawOpen = ""; }
            if (cdataEnd !== null) {
              cdataEnd = (cdataEnd + c).slice(-3);
              if (cdataEnd === "]]>") cdataEnd = null;
            } else if (c === "<") { rawLt++; rawOpen = c; }
            else if (rawOpen && "<![CDATA[".startsWith(rawOpen + c)) {
              rawOpen += c;
              if (rawOpen === "<![CDATA[") { rawLt--; rawOpen = ""; cdataEnd = ""; }
            } else rawOpen = "";
          }
          if (raw === "plaintext") return;
          // The element's own end tag: `</name` and white space, `/` or `>`.
          if (rawEnd.length === raw.length + 2) {
            if (HTML_SPACE.test(c) || c === "/" || c === ">") {
              if (rawLt > 1 || cdataEnd !== null) lost = true;
              css = null;
              tag = raw;
              endTag = true;
              state = c === ">" ? 0 : 4;
              return;
            }
            rawEnd = "";
          }
          if (c === "<") rawEnd = "<";
          else if (rawEnd === "<" && c === "/") rawEnd = "</";
          else if (rawEnd.length >= 2 && c.toLowerCase() === raw[rawEnd.length - 2]) rawEnd += c.toLowerCase();
          else rawEnd = "";
          return;
      }
    }
  };
  return {
    step,
    /** The absolute offset the URL holding the position read to starts at; -1 for none, IN_SCRIPT in a script's code. */
    start(): number {
      if (lost) return -1;
      // A `style` value with a character reference before: its whole value so far, which parsedLead reads as the browser decodes it.
      if (state === 8) return css ? (styleRef ? valueStart : css.start()) : srcset === -1 ? valueStart : srcset === 1 ? srcStart : -1;
      if (state !== 13 || rawDoubt) return -1;
      if (raw === "script") return push === FLIGHT_PUSH.length ? -1 : IN_SCRIPT;
      return css ? css.start() : -1;
    },
    /** Is absolute offset `at`, read to, where a `<script>`'s content starts? */
    pushAt: (at: number) => !lost && state === 13 && raw === "script" && rawStart === at,
    /** The index in `text`, from `i`, of the next character that can change anything: text, raw text and a plain quoted value are skipped to their next `<` or quote. */
    skip(text: string, i: number): number {
      if (lost) return text.length;
      // Not an SVG `<style>` or `<script>`: each character of one counts (rawLt, cdataEnd).
      const plainRaw = state === 13 && raw !== "plaintext" && !css && rawEnd === "" && rawDoubt === null && (push === -1 || push === FLIGHT_PUSH.length);
      const stop = state === 0 || plainRaw ? "<" : state === 8 && quote && !css && srcset === -1 ? quote : "";
      if (!stop) return i;
      const at = text.indexOf(stop, i);
      return at === -1 ? text.length : at;
    },
  };
}

/** A scanner read forward through a body that arrives in pieces: `to` reads it on to absolute offset `end` of `text`, whose first character is at `base`. */
function reader<S extends { step(c: string, pos: number): void; skip?(text: string, i: number): number }>(scan: S): S & { to(text: string, base: number, end: number): void } {
  let pos = 0;
  return Object.assign(scan, {
    to(text: string, base: number, end: number) {
      while (pos < end) {
        if (scan.skip) pos = Math.min(end, base + scan.skip(text, pos - base));
        if (pos === end) return;
        scan.step(text[pos - base], pos);
        pos++;
      }
    },
  });
}

/**
 * `text` from `from` on (what comes before is there to read back into) with
 * each of the box's own `/apps/<id>` references — a whole path segment, not
 * already under a token — made `/apps/<id>/~s/<token>`. `leadAt` answers
 * the text from the start of a reference's URL to it, or null when it is in
 * none (or in doubt). With `root` (the answer's own folder is the app's
 * root), a URL that starts `../<id>` climbs out of the token from there, and
 * is resolved against the app's base as it was meant to: made the same. Unless
 * `final`, it stops at the first reference it cannot decide yet: one whose
 * next characters have not all arrived, or the start of one at the very end.
 * Each reference is decided on all the text there is, so the part returned
 * never cuts the look-ahead of one in it.
 */
function rewriteRefs(text: string, from: number, appId: string, token: string, origin: string, final: boolean, leadAt: (at: number) => string | null, root = false): { out: string; end: number } {
  const ref = `/apps/${appId}`;
  const up = `../${appId}`;
  const to = `${ref}/~s/${token}`;
  const find = (i: number) => {
    const a = text.indexOf(ref, i);
    const b = root ? text.indexOf(up, i) : -1;
    return a === -1 || (b !== -1 && b < a) ? b : a;
  };
  let out = "";
  let last = from;
  let at = find(from);
  while (at !== -1) {
    const climb = text.startsWith(up, at);
    const length = climb ? up.length : ref.length;
    const next = text.slice(at + length, at + length + 4);
    // Another name (`/apps/notes2`) or a file (`/apps/notes.json`), not the app's base.
    const elsewhere = /^[\w.-]/.test(next);
    // Whether a token follows (`/~s/`) is not known yet.
    if (!elsewhere && !final && next.length < 4 && "/~s/".startsWith(next)) return { out: out + text.slice(last, at), end: at };
    const lead = elsewhere || next === "/~s/" ? null : leadAt(at);
    if (lead === null || !(climb ? lead.replace(/[\t\n\r]/g, "") === "" : boxLead(lead, origin))) {
      at = find(at + 1);
      continue;
    }
    out += text.slice(last, at) + to;
    last = at + length;
    at = find(last);
  }
  let end = text.length;
  if (!final) {
    for (let j = Math.max(last, text.length - ref.length + 1); j < text.length; j++) {
      if (ref.startsWith(text.slice(j)) || (root && up.startsWith(text.slice(j)))) { end = j; break; }
    }
  }
  return { out: out + text.slice(last, end), end };
}

/** Every one of the box's own `/apps/<id>` references in code `text` → `/apps/<id>/~s/<token>`; `origin` is the box's, `<scheme>://<host>`. `json`: see codeLead. */
export function rewriteAppBase(text: string, appId: string, token: string, origin = "", json = false): string {
  return rewriteRefs(text, 0, appId, token, origin, true, (at) => codeLead(text, at, json)).out;
}

/**
 * A response header's value with the box's own `/apps/<id>` references made
 * the window's. A header is parsed, not read back from the reference: its
 * URL is the whole value (`Location`), or each `<…>` of a `Link` — never what
 * a `>` or a quote inside another site's URL seems to start
 * (`Location: https://cdn.example/>/apps/<id>/…` is that site's). `root`: see
 * rewriteRefs.
 */
export function rewriteAppHeader(name: string, value: string, appId: string, token: string, origin = "", root = false): string {
  const urls = name.toLowerCase() === "link" ? linkTargets(value) : [[0, value.length]];
  return rewriteRefs(value, 0, appId, token, origin, true, (at) => {
    const url = urls.find(([start, end]) => start <= at && at < end);
    return url ? parsedLead(value.slice(url[0], at)) : null;
  }, root).out;
}

/** The `<…>` targets of a `Link` header, as [start, end) offsets: each link's URL, never one of its parameters. Nothing after a link it cannot read. */
function linkTargets(value: string): number[][] {
  const targets: number[][] = [];
  let i = 0;
  for (;;) {
    while (i < value.length && (HTML_SPACE.test(value[i]) || value[i] === ",")) i++;
    const close = value[i] === "<" ? value.indexOf(">", i) : -1;
    if (close === -1) return targets;
    targets.push([i + 1, close]);
    // Its parameters, to the comma that ends the link: a quoted one may hold a comma.
    for (i = close + 1; i < value.length && value[i] !== ","; i++) {
      if (value[i] === '"') for (i++; i < value.length && value[i] !== '"'; i++) if (value[i] === "\\") i++;
    }
  }
}

const latin1 = (chunk: Uint8Array) => Buffer.from(chunk.buffer, chunk.byteOffset, chunk.byteLength).toString("latin1");
const latin1Bytes = (text: string) => new Uint8Array(Buffer.from(text, "latin1"));

/**
 * rewriteAppBase over a streamed body, chunk by chunk, so a streamed page
 * keeps streaming. On the bytes, whatever the body's encoding: read as
 * latin1 every byte is one character and back again, and the reference is
 * ASCII, which no multi-byte UTF-8 sequence contains. Only the tail from the
 * first reference that cannot be decided yet is held back for the next
 * chunk — never more than one reference and its look-ahead — and the text
 * already passed on is kept, as it came, for the look back. `kind`: how the
 * body is read for where a URL starts — `markup` (HTML: markupScanner), `xml`
 * (XHTML, SVG: markupScanner as XML), `css` (cssScanner) or `code` (read
 * back, codeLead). `root`: see rewriteRefs.
 */
export function rewriteAppBaseStream(body: ReadableStream<Uint8Array>, appId: string, token: string, origin = "", kind: "markup" | "xml" | "css" | "code" = "code", root = false): ReadableStream<Uint8Array> {
  let seen = "";
  let carry = "";
  // The absolute offset of `seen`'s first character.
  let base = 0;
  const scan = kind === "code" ? null : reader(kind === "css" ? cssScanner() : markupScanner(kind === "xml"));
  const step = (chunk: string, final: boolean): string => {
    const text = seen + carry + chunk;
    const leadAt = (at: number): string | null => {
      if (!scan) return codeLead(text, at, false);
      scan.to(text, base, base + at + 1);
      const start = scan.start();
      // A script's code is read back from the reference (codeLead): never for a `../<id>`, whose lead is all of its URL before it.
      if (start === IN_SCRIPT) return root && text.startsWith("../", at) ? null : codeLead(text, at, false);
      // In no URL, or in one that started too long ago to read.
      return start < base ? null : parsedLead(text.slice(start - base, at));
    };
    const { out, end } = rewriteRefs(text, seen.length, appId, token, origin, final, leadAt, root);
    scan?.to(text, base, base + end);
    const keep = Math.max(0, end - URL_SCAN);
    carry = text.slice(end);
    seen = text.slice(keep, end);
    base += keep;
    return out;
  };
  return body.pipeThrough(new TransformStream<Uint8Array, Uint8Array>({
    transform(chunk, controller) {
      const out = step(latin1(chunk), false);
      if (out) controller.enqueue(latin1Bytes(out));
    },
    flush(controller) {
      const out = step("", true);
      if (out) controller.enqueue(latin1Bytes(out));
    },
  }));
}

/**
 * The tags of the Flight rows whose payload is counted, not ended by a
 * newline — `<id>:<tag><hex byte length>,<payload>` — as React's client
 * reads them: `T` a long string, the rest binary (typed arrays, a byte
 * stream).
 */
const FLIGHT_COUNTED_TAGS = new Set("TAOobUSsLlGgMmV");

/**
 * rewriteAppBase over an RSC payload (`text/x-component`), row by row. A row
 * that runs to its newline is rewritten whole; a long string (`T`) is
 * rewritten and its length made the new one — React's client reads exactly
 * the bytes a row declares, so a token added to a string its length did not
 * count would misread every row after it; a binary row passes as it came.
 * Each row is passed on once it is complete.
 */
export function rewriteFlightStream(body: ReadableStream<Uint8Array>, appId: string, token: string, origin = ""): ReadableStream<Uint8Array> {
  const rows = flightRows(appId, token, origin);
  return body.pipeThrough(new TransformStream<Uint8Array, Uint8Array>({
    transform(chunk, controller) {
      const out = rows.take(latin1(chunk));
      if (out) controller.enqueue(latin1Bytes(out));
    },
    flush(controller) {
      const rest = rows.rest();
      if (rest) controller.enqueue(latin1Bytes(rest));
    },
  }));
}

/** The row-by-row rewrite of a Flight stream (rewriteFlightStream), fed latin1 text as it comes: `take` answers the complete rows so far, `rest` what is left. */
function flightRows(appId: string, token: string, origin: string): { take: (input: string) => string; rest: () => string } {
  let rest = "";
  return {
    rest: () => rest,
    take(input) {
      const text = rest + input;
      let out = "";
      let i = 0;
      for (;;) {
        const colon = text.indexOf(":", i);
        if (colon === -1 || colon + 1 >= text.length) break;
        const tag = text[colon + 1];
        let end: number;
        if (FLIGHT_COUNTED_TAGS.has(tag)) {
          const comma = text.indexOf(",", colon + 2);
          if (comma === -1) break;
          // The length the way React's client reads it.
          let size = 0;
          for (let k = colon + 2; k < comma; k++) {
            const c = text.charCodeAt(k);
            size = (size << 4) | (c > 96 ? c - 87 : c - 48);
          }
          end = comma + 1 + Math.max(0, size);
          if (end > text.length) break;
          if (tag === "T") {
            const string = rewriteAppBase(text.slice(comma + 1, end), appId, token, origin, true);
            out += `${text.slice(i, colon + 2)}${string.length.toString(16)},${string}`;
          } else {
            out += text.slice(i, end);
          }
        } else {
          end = text.indexOf("\n", colon + 1) + 1;
          if (end === 0) break;
          out += rewriteAppBase(text.slice(i, end), appId, token, origin, true);
        }
        i = end;
      }
      rest = text.slice(i);
      return out;
    },
  };
}

/** What Next.js escapes in a JSON string it puts in a `<script>` (its htmlEscapeJsonString). */
const htmlEscapeJson = (json: string) => json.replace(/[&><\u2028\u2029]/g, (c) => `\\u${c.charCodeAt(0).toString(16).padStart(4, "0")}`);

/**
 * The RSC rows a Next.js page inlines in its HTML, rewritten the way
 * rewriteFlightStream rewrites a client navigation's: each
 * `self.__next_f.push([1,"…"])` (text) or `([3,"…"])` (base64 bytes) is
 * decoded, its rows go through the same row-by-row rewrite — one stream
 * across the page, since a long string's declared length and its text often
 * arrive in two pushes — and the result is written back the way Next.js
 * writes it. A push may come out shorter, or empty, when a row runs on into
 * the next one. Only a push that is a `<script>`'s content is one: right
 * after the start tag, as the page is parsed (markupScanner — not text, and
 * not a comment, that shows one), a string the script's end tag does not
 * cut. A push it cannot decode, like everything else in the page, passes as
 * it came (the page itself is rewritten by rewriteAppBaseStream, which leaves
 * these alone). `xml`: the page is XHTML, parsed the way rewriteAppBaseStream's
 * `xml` reads it.
 */
export function rewriteInlineFlightStream(body: ReadableStream<Uint8Array>, appId: string, token: string, origin = "", xml = false): ReadableStream<Uint8Array> {
  const rows = flightRows(appId, token, origin);
  const scan = reader(markupScanner(xml));
  // The absolute offset of `carry`'s first character.
  let base = 0;
  let carry = "";
  const push = (bytes: Buffer): string => {
    const text = bytes.toString("utf8");
    const json = Buffer.from(text, "utf8").equals(bytes) ? `[1,${htmlEscapeJson(JSON.stringify(text))}` : `[3,${JSON.stringify(bytes.toString("base64"))}`;
    return Buffer.from(json, "utf8").toString("latin1");
  };
  return body.pipeThrough(new TransformStream<Uint8Array, Uint8Array>({
    transform(chunk, controller) {
      const text = carry + latin1(chunk);
      let out = "";
      let i = 0;
      for (;;) {
        const p = text.indexOf(FLIGHT_PUSH, i);
        if (p === -1) {
          let keep = text.length;
          for (let j = Math.max(i, text.length - FLIGHT_PUSH.length + 1); j < text.length; j++) {
            if (FLIGHT_PUSH.startsWith(text.slice(j))) { keep = j; break; }
          }
          out += text.slice(i, keep);
          i = keep;
          break;
        }
        const open = p + FLIGHT_PUSH.length;
        if (text.length < open + 4) { out += text.slice(i, p); i = p; break; }
        const kind = /^\[([13]),"/.exec(text.slice(open, open + 4));
        scan.to(text, base, base + p);
        if (!kind || !scan.pushAt(base + p)) { out += text.slice(i, open); i = open; continue; }
        // The string's closing quote: the first one no backslash escapes.
        let q = open + 4;
        while (q < text.length && text[q] !== '"') q += text[q] === "\\" ? 2 : 1;
        if (q >= text.length) { out += text.slice(i, p); i = p; break; }
        const literal = Buffer.from(text.slice(open + 3, q + 1), "latin1").toString("utf8");
        // A string the script's end tag cuts is not the script's, one that is not JSON cannot be decoded: either passes as it came.
        let value: string | undefined;
        try { value = /<\/script/i.test(literal) ? undefined : JSON.parse(literal); } catch { /* passes as it came */ }
        if (value === undefined) { out += text.slice(i, open); i = open; continue; }
        const bytes = kind[1] === "1" ? Buffer.from(value, "utf8") : Buffer.from(value, "base64");
        out += text.slice(i, open) + push(Buffer.from(rows.take(bytes.toString("latin1")), "latin1"));
        i = q + 1;
      }
      scan.to(text, base, base + i);
      carry = text.slice(i);
      base += i;
      if (out) controller.enqueue(latin1Bytes(out));
    },
    flush(controller) {
      // A row the page never finished (never so from Next.js): handed on as it came, in a push of its own.
      const rest = rows.rest();
      const tail = carry + (rest ? `<script>${FLIGHT_PUSH}${push(Buffer.from(rest, "latin1"))}])</script>` : "");
      if (tail) controller.enqueue(latin1Bytes(tail));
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

/**
 * A window or frame NAVIGATING to a page, and nothing else: the one answer the
 * Screenshot app's guest goes into (TASK-3124). Over plain HTTP a browser
 * sends no fetch metadata, and `Accept: text/html` alone is also what an app's
 * own fetch of an HTML fragment may send (htmx, Turbo, a partial loader) —
 * a guest spliced into that would land in whatever the app swaps it into.
 * Every browser marks a navigation `Upgrade-Insecure-Requests: 1`; a fetch or
 * XHR does not.
 */
export function isNavigationRequest(headers: Headers): boolean {
  if (!isDocumentRequest(headers)) return false;
  return headers.has("sec-fetch-dest") || headers.get("upgrade-insecure-requests") === "1";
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
