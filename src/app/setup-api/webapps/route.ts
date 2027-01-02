export const dynamic = "force-dynamic";

import { NextRequest, NextResponse } from "next/server";
import fs from "fs/promises";
import path from "@/lib/runtime-path";
import {
  APP_ID_RE,
  LEGACY_STUB_MAX_BYTES,
  ValidationError,
  deployWebapp,
  legacyRedirectPort,
  serverAppDownHtml,
  webappPath,
  writeWebappIndex,
} from "@/lib/code-projects";
import { listenerOwnedBy, listenerRefusal, projectFolderFor, registeredServer, registerServerApp } from "@/lib/app-proxy";
import { appProxyPath, readClawboxManifest } from "@/lib/clawbox-manifest";
import { createSerialLock } from "@/lib/serial-lock";
import { get as configGet } from "@/lib/config-store";
import { legacyWebappDocument } from "@/lib/webapp-legacy-storage";
import { isReservedAppId } from "@/lib/webapp-registry";
import { WEBAPP_DOCUMENT_CSP } from "@/lib/webapp-sandbox";
import { appStyleById, appStyleOf, injectAppStyle, unknownAppStyleMessage } from "@/lib/app-styles";
import { injectFrameCaptureGuest } from "@/lib/screenshot/frame-capture-guest";

/**
 * One desktop registration at a time.
 *
 * Putting an app on the desktop reads `pref:installed_apps` and
 * `pref:installed_meta` out of config.json, adds one entry and writes the whole
 * map back (`registerWebappInPreferences`, reached from both
 * `registerServerApp` and `deployWebapp`). There are awaits between that read
 * and the write, so two registrations in flight together each start from the
 * same snapshot and the second one's write drops the first one's entry: a
 * legacy stub migrated while another app was being created took that app off
 * the desktop — its files still on disk, no icon anywhere.
 *
 * This lock covers the two registrations started HERE, which is where the
 * migration below made a second one reachable from a plain GET. The
 * read-modify-write itself lives in src/lib/webapp-registry.ts, so a
 * registration begun on another route (apps/install, a coding run's settle)
 * can still race one of ours — closing that off needs the same lock one level
 * down, in the registry.
 */
const withDesktopRegistration = createSerialLock();

const MIME_TYPES: Record<string, string> = {
  ".html": "text/html; charset=utf-8",
  ".htm": "text/html; charset=utf-8",
  ".css": "text/css; charset=utf-8",
  ".js": "application/javascript; charset=utf-8",
  ".json": "application/json; charset=utf-8",
  ".svg": "image/svg+xml",
  ".png": "image/png",
  ".jpg": "image/jpeg",
  ".jpeg": "image/jpeg",
  ".gif": "image/gif",
  ".ico": "image/x-icon",
  ".woff": "font/woff",
  ".woff2": "font/woff2",
  ".txt": "text/plain; charset=utf-8",
};

function htmlPage(html: string, status = 200): NextResponse {
  return new NextResponse(html, {
    status,
    headers: { "Content-Type": "text/html; charset=utf-8", "Cache-Control": "no-store" },
  });
}

/**
 * A server app's page, answered by sending the frame to `/apps/<id>/` from
 * HERE rather than with the stub's script. The navigation a sandboxed frame
 * makes itself carries no cookie (that is what the sandbox is for), so the
 * stub's `location.replace` reached `/apps/<id>/` without the owner's
 * session and the signed-in owner met the box's login screen inside the
 * app's window. A redirect stays the navigation the desktop started, and the
 * cookie goes with it — on the LAN and through the tunnel alike.
 *
 * Relative, so it stays on whatever address the owner came in on (a tunnel's
 * hostname is not this server's), and never cached: the id may be a plain
 * page again after an uninstall.
 */
function serverAppRedirect(appId: string): NextResponse {
  return new NextResponse(null, {
    status: 302,
    headers: { Location: appProxyPath(appId), "Cache-Control": "no-store" },
  });
}

/** The app's saved display name, or its id when there is no readable meta.json. */
async function appDisplayName(appId: string): Promise<string> {
  try {
    const parsed: unknown = JSON.parse(await fs.readFile(path.join(webappPath(appId), "meta.json"), "utf-8"));
    const name = parsed && typeof parsed === "object" ? (parsed as { name?: unknown }).name : null;
    return typeof name === "string" && name.trim() ? name : appId;
  } catch {
    return appId;
  }
}

/**
 * Whether the owner marked this app public — the one case the middleware lets
 * this route answer WITHOUT a session (src/proxy.ts, step 4b), so the one
 * case whose page must not carry the app's saved data. Unreadable reads as
 * public: the cost of being wrong that way is a page that saves nothing.
 */
async function isPublicWebapp(appId: string): Promise<boolean> {
  try {
    const meta = await configGet("pref:installed_meta");
    if (!meta || typeof meta !== "object") return false;
    const entry = Object.hasOwn(meta, appId) ? (meta as Record<string, unknown>)[appId] : null;
    return !!entry && typeof entry === "object" && (entry as { public?: unknown }).public === true;
  } catch {
    return true;
  }
}

/**
 * What to serve INSTEAD of a legacy `location.hostname:<port>` stub — or null
 * when the stub is still the right answer.
 *
 * Those stubs predate `/apps/<id>/` (src/lib/app-proxy.ts) and are still on
 * disk on every box that shipped. Two things go wrong with one:
 *
 *  - the link names a host and a port, which is right only on the LAN: through
 *    a tunnel the box is port 80 and nothing else, and the hostname changes
 *    every time the tunnel restarts;
 *  - when the app's server is not running the window is whatever the browser
 *    makes of ERR_CONNECTION_REFUSED — an empty white rectangle with no way to
 *    tell "not started" from "broken", which is the defect this fixes.
 *
 * So: a project that declares a port in its clawbox.json knows the proxy
 * convention and is MIGRATED once (the same registration the Coding Agent
 * performs, listener check included, so nothing here trusts the manifest
 * alone). Anything else is left exactly as it is while something answers on
 * the port — the stub works on the LAN today and a page of ours in its place
 * would be a regression — and is replaced by the box's own sentence only when
 * the port is silent, which is the white rectangle.
 */
async function answerForLegacyStub(appId: string, html: string): Promise<NextResponse | null> {
  const port = legacyRedirectPort(html);
  if (port === null) return null;

  const directory = await projectFolderFor(appId);
  const manifest = directory ? await readClawboxManifest(directory) : null;
  if (directory && manifest?.port) {
    const outcome = await withDesktopRegistration(() => registerServerApp({ id: appId, directory, manifest }));
    // A refusal is not the end of it: the manifest may name a port the owner
    // has not started while the stub's own port is serving happily.
    if (outcome.ok) return serverAppRedirect(appId);
  }

  const verdict = await listenerOwnedBy(port, directory ?? webappPath(appId));
  if (verdict !== "not_listening") return null;
  return htmlPage(serverAppDownHtml(await appDisplayName(appId), listenerRefusal("not_listening", port)), 502);
}

/**
 * GET /setup-api/webapps?app=<appId>           — serve index.html
 * GET /setup-api/webapps?app=<appId>&file=x.js — serve asset file
 *
 * Every answer — the document, an asset, the stub pages, the refusals —
 * carries `Content-Security-Policy: sandbox …` (WEBAPP_DOCUMENT_CSP), so the
 * agent's HTML has an opaque origin when it is opened TOP-LEVEL and not only
 * when a page of ours frames it: `launch: "window"`, a chat link and a share
 * link all navigate to this URL as a first-class document, where the script
 * used to run with the owner's session cookie. Set on every response rather
 * than on text/html alone because the directive is inert on a stylesheet and
 * an `&file=x.svg` navigated top-level runs script just the same.
 *
 * FOR THE RECORD ONLY: in production this header never reaches the wire from
 * here. next.config.ts `headers()` already sets a Content-Security-Policy for
 * this path before the handler runs, and a handler's value for a key that is
 * already present is dropped, not appended. The second `headers()` entry in
 * next.config.ts, with `source: "/setup-api/webapps"`, is what actually ships
 * the sandbox; this copy keeps the route honest on its own (and is what a
 * route test can see), and is harmless when the config's value wins.
 */
export async function GET(request: NextRequest) {
  const res = await withFrameCaptureGuest(await serveWebappFile(request));
  res.headers.set("Content-Security-Policy", WEBAPP_DOCUMENT_CSP);
  return res;
}

/**
 * Every HTML page this route serves — the app's own documents, the legacy
 * layer's, the stub pages — carries the Screenshot app's frame-capture guest
 * (src/lib/screenshot/frame-capture-guest.ts, TASK-3124): the sandboxed frame
 * cannot be read by the desktop, so it draws itself when the desktop asks.
 * Inserted into the bytes, so the page's own charset is left alone.
 */
async function withFrameCaptureGuest(res: NextResponse): Promise<NextResponse> {
  if (!/^text\/html\b/i.test(res.headers.get("Content-Type") ?? "") || !res.body) return res;
  const page = injectFrameCaptureGuest(new Uint8Array(await res.arrayBuffer()));
  const headers = new Headers(res.headers);
  headers.delete("Content-Length");
  return new NextResponse(page, { status: res.status, statusText: res.statusText, headers });
}

async function serveWebappFile(request: NextRequest): Promise<NextResponse> {
  const appId = request.nextUrl.searchParams.get("app");
  if (!appId || !APP_ID_RE.test(appId)) {
    return NextResponse.json({ error: "Invalid app ID" }, { status: 400 });
  }

  const file = request.nextUrl.searchParams.get("file") || "index.html";

  // Prevent path traversal, in both halves of the path: the app's own folder
  // comes from `webappPath`, which builds it from the id REBUILT out of the
  // alphabet rather than from the string that passed APP_ID_RE (a `.test()`
  // leaves the caller's value in play — the discipline safeProjectId,
  // safeSkillName and safeAppId all state), and the containment check below
  // covers the `file` half.
  //
  // Caught, because `webappPath` REFUSES by throwing. APP_ID_RE and the
  // alphabet it rebuilds from say the same thing today, so this cannot fire —
  // but this route's whole point is that the two are separate rules that have
  // moved before, and the POST below already answers 400 for that throw. An
  // uncaught one here would be a 500 over a bad query string.
  let appDir: string;
  try {
    appDir = webappPath(appId);
  } catch {
    return NextResponse.json({ error: "Invalid app ID" }, { status: 400 });
  }
  const filePath = path.resolve(appDir, file);
  if (!filePath.startsWith(appDir + path.sep) && filePath !== appDir) {
    return NextResponse.json({ error: "Invalid file path" }, { status: 400 });
  }

  // A registered server app's page is the stub registerServerApp wrote; the
  // frame goes to the app itself instead. See serverAppRedirect.
  if (filePath === path.join(appDir, "index.html") && await registeredServer(appId).catch(() => null)) {
    return serverAppRedirect(appId);
  }

  try {
    const content = await fs.readFile(filePath);

    // Only the app's own document, and only one small enough to BE a stub:
    // an app's real index.html must never be decoded to look at.
    if (filePath === path.join(appDir, "index.html") && content.length <= LEGACY_STUB_MAX_BYTES) {
      // Its own catch: the enclosing one answers 404 "File not found", and a
      // failed listener probe must not turn a file that IS there into one that
      // is not. Falling through serves the stub, which is what happened before.
      let answer: NextResponse | null = null;
      try {
        answer = await answerForLegacyStub(appId, content.toString("utf-8"));
      } catch (err) {
        console.warn(`[webapps] could not check the ${appId} stub: ${err instanceof Error ? err.message : String(err)}`);
      }
      if (answer) return answer;
    }

    // A webapp built before v4.0 stores its data the way the ClawBox origin
    // allowed back then; the legacy-storage layer gives that back inside the
    // sandbox (src/lib/webapp-legacy-storage.ts). Only the app's own document,
    // and only once the boot migration has moved its data — null otherwise,
    // and the file is served exactly as it is.
    if (filePath === path.join(appDir, "index.html")) {
      const document = await legacyWebappDocument(appId, content.toString("utf-8"), {
        isPublic: () => isPublicWebapp(appId),
      });
      if (document !== null) {
        // no-store: the page carries the app's saved localStorage.
        return new NextResponse(document, {
          headers: { "Content-Type": "text/html; charset=utf-8", "Cache-Control": "no-store" },
        });
      }
    }

    const ext = path.extname(filePath).toLowerCase();
    const contentType = MIME_TYPES[ext] || "application/octet-stream";

    return new NextResponse(content, {
      headers: {
        "Content-Type": contentType,
        "Cache-Control": "no-cache",
      },
    });
  } catch {
    return NextResponse.json({ error: "File not found" }, { status: 404 });
  }
}

/**
 * Whether GET would read this page as a legacy host:port stub. POST asks it of
 * the page it received AND of the page it is about to save: replacing a style
 * block with a shorter one can bring a redirect-like page to the limit, and a
 * 200 here followed by GET's 502 is the disagreement this keeps out.
 */
function readsAsStub(html: string): boolean {
  return Buffer.byteLength(html, "utf-8") <= LEGACY_STUB_MAX_BYTES && legacyRedirectPort(html) !== null;
}

function styledStubRefusal(): NextResponse {
  return NextResponse.json({ error: "This page only redirects to a server app's port, and such a page takes no app style. A server app goes on the desktop from its Coding Agent project, at its own /apps/<id>/ address, not as a redirect page." }, { status: 400 });
}

/** POST /setup-api/webapps — create/update a webapp */
export async function POST(request: NextRequest) {
  try {
    const body = await request.json();
    const { appId, name, color, icon, style } = body;
    let { html } = body;

    // `APP_ID_RE` admits `__proto__` — every character of it is in
    // `[A-Za-z0-9_-]` — and the id becomes an object KEY in the desktop
    // registry. The registry refuses it at its own door, by throwing; asking
    // here turns that into the 400 it is, rather than the 500 a throw would
    // reach the handler below as.
    if (!appId || !APP_ID_RE.test(appId) || isReservedAppId(appId)) {
      return NextResponse.json({ error: "Invalid app ID" }, { status: 400 });
    }
    if (!html || typeof html !== "string") {
      return NextResponse.json({ error: "HTML content required" }, { status: 400 });
    }
    if (Buffer.byteLength(html, "utf-8") > 1_048_576) {
      return NextResponse.json({ error: "HTML content too large (max 1MB)" }, { status: 413 });
    }
    if (style != null && (typeof style !== "string" || !appStyleById(style))) {
      return NextResponse.json({ error: unknownAppStyleMessage(String(style)) }, { status: 400 });
    }
    // A legacy host:port stub takes no style: the CSS could push it past
    // LEGACY_STUB_MAX_BYTES, and GET would then serve it as an ordinary page.
    // GET's limit is in bytes, so only a page GET would read as a stub is one.
    const isStub = readsAsStub(html);
    if (style != null && isStub) return styledStubRefusal();

    // Distinguish a create from an update by whether the payload carries a
    // `name` property — not its truthiness. A POST with `name: ""` is an
    // invalid create (400), not a silent update that would leave the app
    // without meta.json or desktop registration.
    let savedColor: string | undefined;
    const hasName = Object.prototype.hasOwnProperty.call(body, "name");
    if (hasName) {
      // Create: write index.html + meta.json and durably register on the
      // desktop via the shared chokepoint (keeps the on-disk layout in lockstep
      // with buildProject, and the app appears even if the desktop wasn't open
      // to consume the ui:pending-action handoff).
      if (typeof name !== "string" || name.trim() === "") {
        return NextResponse.json({ error: "Name is required" }, { status: 400 });
      }
      // The app style (src/lib/app-styles.ts): its fonts, variables and page
      // defaults go into the page.
      if (typeof style === "string") html = injectAppStyle(html, style);
      if (typeof style === "string" && readsAsStub(html)) return styledStubRefusal();
      savedColor = await withDesktopRegistration(() => deployWebapp(appId, html, { name, color, icon }));
    } else {
      // Update: only rewrite the HTML. Re-stamping meta.json here would clobber
      // the saved display name (an update carries no `name`), and re-registering
      // is unnecessary — the app is already on the desktop. Reject updates to an
      // app that was never created so a typo'd appId can't half-deploy.
      const exists = await fs
        .stat(path.join(webappPath(appId), "meta.json"))
        .then(() => true)
        .catch(() => false);
      if (!exists) {
        return NextResponse.json({ error: "Webapp not found" }, { status: 404 });
      }
      // The named style, or without one the style the page already has: an
      // update sends the whole page again, and the app must not lose its style
      // to it. A page that never had one (an app from before the kit) is left
      // as it is. The old page is read only for its style, so a full
      // replacement that needs none of it (a named style, a stub) still
      // replaces a page that cannot be read.
      let current = "";
      try {
        if (typeof style !== "string" && !isStub) current = String(await fs.readFile(path.join(webappPath(appId), "index.html"), "utf-8"));
      } catch (err) {
        // No page to keep a style from; any other failure must not drop it.
        if ((err as NodeJS.ErrnoException)?.code !== "ENOENT") throw err;
      }
      const keep = typeof style === "string" ? style : appStyleOf(current);
      // Nor does a stub inherit one (see the guard above).
      if (keep && !isStub) html = injectAppStyle(html, keep);
      if (keep && !isStub && readsAsStub(html)) return styledStubRefusal();
      await writeWebappIndex(appId, html);
    }

    return NextResponse.json({
      success: true,
      url: `/setup-api/webapps?app=${appId}`,
      // A create only: the tile's colour, for the caller's own desktop notice.
      color: savedColor,
    });
  } catch (err) {
    // A rejected field is the caller's to fix, so answer 400 rather than
    // reporting it as a server failure.
    if (err instanceof ValidationError) {
      return NextResponse.json({ error: err.message }, { status: 400 });
    }
    return NextResponse.json(
      { error: err instanceof Error ? err.message : "Failed to create webapp" },
      { status: 500 }
    );
  }
}
