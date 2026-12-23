import { ownsLocalPreview } from "@/lib/coding-local-preview";
export const dynamic = "force-dynamic";

import { NextResponse } from "next/server";
import { execFile } from "child_process";
import path from "@/lib/runtime-path";
import { promisify } from "util";
import { describePortOwner, findPlaywrightChromium, portOwnerPid, probeCdp } from "@/lib/cdp-probe";
import net from "net";
import fs from "fs";
import os from "os";
import { fileURLToPath, pathToFileURL } from "url";
import { activeRunDirectory, activeRunId, getRun, getRealBrowser } from "@/lib/coding-agent";
import type { BrowserKind } from "@/lib/browser-sessions";
import {
  acquireRunBrowser,
  closeRunBrowser,
  closeRunBrowserIfIdle,
  closeSession,
  dropSession,
  forgetRunBrowser,
  getSession,
  makeRunBrowserProfileDir,
  openSession,
  removeRunBrowserProfileDir,
  RunEndedError,
  sessionCount,
  sweepIdle,
  touchSession,
  type RunBrowser,
} from "@/lib/browser-sessions";
import { getBrowserStartUrl, writeBrowserLaunchEnv } from "@/lib/browser-setup";
import { cdpEndpoint, parseBrowserEnv, readDesktopBrowserConfig, type DesktopBrowserConfig } from "@/lib/desktop-browser-config";
import { findBrowserOnPortPids, findClawboxBrowserPids } from "@/lib/process-match";
import { isInside } from "@/lib/file-guard";
import { isPrivateIp, lookupWithTimeout } from "@/lib/private-address";
import { chromiumSandboxArgs } from "@/lib/chromium-sandbox";
import { ensureArtifactsDir } from "@/lib/coding-agent-artifacts";
import { logSafe } from "@/lib/log-safe";
import { describeImage } from "@/lib/vision-describe";

const exec = promisify(execFile);
// The desktop browser's CDP port is the owner's to choose
// (src/lib/desktop-browser-config.ts) and is read for every attach.
// Every screenshot is bounded: Playwright's default is 30 s, and a renderer
// wedged on a heavy page (a WebGL scene mid-compile) would otherwise hold the
// whole request — and the coding run waiting on it — for that long on each
// call. 15 s is well above a healthy capture and short enough that the caller
// gets its "could not capture the page" and moves on.
const SCREENSHOT_TIMEOUT_MS = 15_000;

// SEC-4: the automation browser must not be steerable to `file://` (local-file
// exfil — the JSON response hands back a screenshot of whatever it renders) or
// to the device's own internal services (SSRF). Restrict to http(s) and reject
// hosts that are, or resolve to, loopback/private/link-local addresses.
// One scoped exception: file:// inside the ACTIVE coding run's own folder —
// see validateFileNavUrl.

/**
 * The one file:// exception to SEC-4: the coding agent viewing the page IT is
 * building. Only the ACTIVE run's working folder is reachable — anything else
 * (config stores, token files, another run's folder) would end up rendered
 * into a screenshot the vision model happily transcribes, which is exactly
 * the exfil SEC-4 blocks. Realpath on both sides so a symlink a run planted
 * inside its folder cannot point the browser outside it.
 *
 * The grant is deliberately TEMPORAL, not per-caller: while a run is live,
 * any holder of the cookie-or-bearer gate may open file:// into that run's
 * folder. On a single-owner appliance with one-run-at-a-time that is the
 * run's own working set either way; a per-run capability token would be real
 * machinery for marginal gain here.
 *
 * What is CHECKED is what is OPENED: the browser is sent to the resolved
 * path, not the address the caller wrote. A symlink in the run's folder that
 * pointed inside it when it was checked and is swapped to point outside a
 * moment later would otherwise be followed by Chromium, not by this check.
 */
type NavDecision = { ok: true; url: string } | { ok: false; error: string };

function resolveFileNavUrl(parsed: URL, runId?: string | null): NavDecision {
  const activeDir = runId ? liveBrowserRun(runId)?.directory : activeRunDirectory();
  if (!activeDir) return { ok: false, error: "Blocked URL scheme: file: (no coding run is active)" };
  let real: string;
  let realDir: string;
  try {
    real = fs.realpathSync(fileURLToPath(parsed));
    realDir = fs.realpathSync(activeDir);
  } catch {
    return { ok: false, error: "Blocked file address (file not found)" };
  }
  if (!isInside(real, realDir)) {
    return { ok: false, error: "Blocked file address (outside the active coding run's folder)" };
  }
  // The page may read its own query and fragment; both ride along unchanged.
  const resolved = pathToFileURL(real);
  resolved.search = parsed.search;
  resolved.hash = parsed.hash;
  return { ok: true, url: resolved.href };
}

/** The address the browser may be sent to for `url`, or why it may not. */
function liveBrowserRun(id: string) {
  const run = getRun(id);
  return run?.status === "running" ? run : null;
}

/**
 * The loopback names a run's preview can be served on — the URL parser has
 * already folded 127.1, 0x7f.0.0.1 and the long forms of ::1 into these.
 * Other 127/8 addresses fall to the private-address check like the LAN does.
 */
const LOOPBACK_HOSTS = new Set(["127.0.0.1", "localhost", "[::1]"]);

/**
 * A run asking for a loopback port it does not serve is told so in words of
 * its own: "internal address" sent runs off to find a public URL, when the
 * fix is to serve the project from the run itself (scripts/clawbox-preview.mjs).
 */
const UNOWNED_LOOPBACK = "Blocked loopback address (not served by this run)";

async function resolveNavUrl(url: string, runId?: string | null): Promise<NavDecision> {
  let parsed: URL;
  try {
    parsed = new URL(url);
  } catch {
    return { ok: false, error: "Invalid URL" };
  }
  if (parsed.protocol === "file:") {
    return resolveFileNavUrl(parsed, runId);
  }
  if (parsed.protocol !== "http:" && parsed.protocol !== "https:") {
    return { ok: false, error: `Blocked URL scheme: ${parsed.protocol} (only http/https allowed)` };
  }
  // The one loopback exception to SEC-4: the live run's own server, its
  // listeners proven to be the run's on every navigation and asset origin
  // (src/lib/coding-local-preview.ts). LAN, link-local and *.localhost never are.
  if (runId && LOOPBACK_HOSTS.has(parsed.hostname)) {
    return await ownsLocalPreview(parsed, liveBrowserRun(runId))
      ? { ok: true, url }
      : { ok: false, error: UNOWNED_LOOPBACK };
  }
  const host = parsed.hostname.replace(/^\[|\]$/g, "");
  if (host === "localhost" || host.endsWith(".localhost")) return { ok: false, error: "Blocked internal host" };
  if (net.isIP(host)) {
    return isPrivateIp(host) ? { ok: false, error: "Blocked internal address" } : { ok: true, url };
  }
  try {
    const results = await lookupWithTimeout(host);
    if (results.some((r) => isPrivateIp(r.address))) return { ok: false, error: "Blocked internal address" };
  } catch {
    return { ok: false, error: "Host did not resolve" };
  }
  return { ok: true, url };
}

/** Returns an error message if the URL is not safe to navigate to, else null. */
async function validateNavUrl(url: string, runId?: string | null): Promise<string | null> {
  const nav = await resolveNavUrl(url, runId);
  return nav.ok ? null : nav.error;
}

// validateNavUrl only vets the URL the caller passes; page.goto then follows
// HTTP 3xx redirects and re-resolves DNS itself, so a public URL that 302s to
// (or DNS-rebinds onto) an internal host would still be reached and screenshot.
// Install a request-level guard on the page that re-validates every top-level
// navigation — including each redirect hop — against the same private-address
// rules, aborting before the browser connects. Idempotent per page.
type GuardablePage = {
  route: (glob: string, handler: (route: {
    request: () => { url: () => string; isNavigationRequest: () => boolean };
    abort: (reason?: string) => Promise<void>;
    continue: () => Promise<void>;
  }) => void | Promise<void>) => Promise<void>;
  __navGuardInstalled?: boolean;
};
async function installNavGuard(page: GuardablePage, runId?: string | null): Promise<void> {
  if (page.__navGuardInstalled) return;
  page.__navGuardInstalled = true;
  // Page-local and run-bound. Coalesce parallel asset requests as well as reuse
  // recent validations, without carrying an origin grant to a different page.
  const origins = new Map<string, { at: number; check: Promise<string | null> }>();
  await page.route("**/*", async (route) => {
    const req = route.request();
    const navigation = req.isNavigationRequest();
    // Legacy unowned pages retain their navigation-only policy. Owned pages
    // also vet asset origins, with a short cache to avoid DNS/ss work per asset.
    if (!navigation && !runId) {
      await route.continue();
      return;
    }
    if (runId && !liveBrowserRun(runId)) {
      await route.abort("blockedbyclient");
      return;
    }
    let origin: string | null = null;
    try {
      const url = new URL(req.url());
      // File containment and credential-bearing URLs must always be checked.
      if (["http:", "https:"].includes(url.protocol) && !url.username && !url.password) origin = url.origin;
    } catch { /* Invalid URLs are rejected by validateNavUrl below. */ }
    const cached = origin ? origins.get(origin) : undefined;
    // Navigations (including redirect hops) ALWAYS revalidate ownership/DNS.
    const reuse = !navigation && cached && Date.now() - cached.at < 5000;
    const check = reuse ? cached.check : validateNavUrl(req.url(), runId);
    if (origin && !reuse) {
      if (origins.size >= 128) origins.delete(origins.keys().next().value!);
      origins.set(origin, { at: Date.now(), check });
    }
    const err = await check;
    if (err) {
      await route.abort("blockedbyclient");
      return;
    }
    await route.continue();
  });
}

// Playwright key name mapping (browser KeyboardEvent.key → Playwright key names)
const KEY_MAP: Record<string, string> = {
  Enter: "Enter",
  Backspace: "Backspace",
  Tab: "Tab",
  Escape: "Escape",
  Delete: "Delete",
  ArrowUp: "ArrowUp",
  ArrowDown: "ArrowDown",
  ArrowLeft: "ArrowLeft",
  ArrowRight: "ArrowRight",
  Home: "Home",
  End: "End",
  PageUp: "PageUp",
  PageDown: "PageDown",
  " ": "Space",
  Control: "Control",
  Shift: "Shift",
  Alt: "Alt",
  Meta: "Meta",
  F1: "F1", F2: "F2", F3: "F3", F4: "F4", F5: "F5", F6: "F6",
  F7: "F7", F8: "F8", F9: "F9", F10: "F10", F11: "F11", F12: "F12",
};

// The session store itself lives in src/lib/browser-sessions.ts: a coding run
// has to be able to close ITS pages when it settles, and the runner cannot
// reach into a route module to do it. Sessions only hold page refs — the
// Playwright Browser + context are cached once per process and reused across
// them. The previous design called connectOverCDP on every launch, which piled
// up concurrent CDP clients and could stall the second connect for 5+ s under
// load; agents surfaced that as "Browser control is currently blocked by a CDP
// connection timeout (ws://127.0.0.1:18800)".
setInterval(() => {
  for (const id of sweepIdle()) console.log(`[Browser] Cleaned up stale session: ${id}`);
  closeOwnedBrowserIfIdle();
}, 60_000);

// Shared Playwright Browser handles, reused across sessions. Recreated on
// next access if the underlying Chromium disconnects (e.g. service restart).
//
// One slot per KIND, because the owner's switch can move between two sessions
// and a page already open on the other browser has to keep working: closing
// the handle a live session is driving to honour a preference change would
// take that session's page down with it.
let desktopBrowser: import("playwright").Browser | null = null;
let desktopBrowserPromise: Promise<import("playwright").Browser> | null = null;
// The endpoint that handle is attached to. The owner can point the desktop
// browser at another port while the server runs; a handle on the old one is
// then set aside (never closed — it is somebody's window) and the next
// session attaches to the configured one.
let desktopEndpoint: string | null = null;
// The Chromium WE launched — for a foreign CDP port, a desktop launch that
// failed, or an owner who switched the screen off. The desktop's is only
// attached to and must never be closed from here. Ours is headless and
// invisible, so with only pages ever closed it stayed resident for the life of
// the web server; it is closed once the last session is gone instead, and the
// next launch starts a fresh one.
let ownBrowser: import("playwright").Browser | null = null;
let ownBrowserPromise: Promise<import("playwright").Browser> | null = null;

/** Close the Chromium of our own once no session refers to it. Never the desktop's. */
function closeOwnedBrowserIfIdle(): void {
  if (sessionCount("headless") > 0 || !ownBrowser) return;
  const browser = ownBrowser;
  ownBrowser = null;
  browser.close().catch(() => {});
  console.log("[Browser] Closed the headless Chromium of our own: no session left");
}

/** How to attach to the desktop browser: its endpoint, and the Origin to send (none for an owner-started browser). */
interface DesktopAttach {
  endpoint: string;
  origin: string | undefined;
}

/**
 * Ready means OURS: /json/version answering is not enough, because another
 * program's Chromium on this port answers it too and then rejects our
 * Origin on the upgrade (seen live: the OpenClaw gateway's own browser sat
 * on 18800 for hours while this said "ready"). See src/lib/cdp-probe.ts.
 *
 * One rejection is still the desktop browser: the owner's own, on the
 * configured profile and port, started by the owner rather than by
 * scripts/launch-browser.sh — so without our --remote-allow-origins. Chromium
 * checks the Origin only when one is sent, so that browser is attached to
 * without one. It is recognised by its process (configured profile AND
 * configured port in its argv), never by the answer on the port.
 */
async function desktopCdpState(config: DesktopBrowserConfig): Promise<{ state: "ours" | "foreign" | "down"; attach: DesktopAttach }> {
  const endpoint = cdpEndpoint(config);
  const state = await probeCdp(endpoint, endpoint);
  if (state === "foreign") {
    // The configured browser must be the one LISTENING, not merely one that
    // was given the port: started on a port another browser already held, it
    // runs on without CDP, and the answer would be that other browser's.
    const [pids, listener] = await Promise.all([findBrowserOnPortPids(config), portOwnerPid(config.cdpPort)]);
    if (listener !== null && pids.includes(listener)) {
      return { state: "ours", attach: { endpoint, origin: undefined } };
    }
  }
  return { state, attach: { endpoint, origin: endpoint } };
}

/**
 * Bring ClawBox's own Chromium up unless it already is.
 *
 * "desktop" — it is up (or came up); "foreign" — the port is held by somebody
 * else's Chromium, so our service could not bind it and starting it would only
 * fail; "unavailable" — the launch produced nothing. The last two are not
 * errors here: the caller answers them with the headless browser and says so.
 */
async function ensureDesktopBrowserRunning(
  config: DesktopBrowserConfig,
): Promise<{ where: "desktop"; attach: DesktopAttach } | { where: "foreign" | "unavailable" }> {
  const cdpPort = config.cdpPort;
  const first = await desktopCdpState(config);
  if (first.state === "ours") return { where: "desktop", attach: first.attach };
  if (first.state === "foreign") {
    // Naming the squatter is ss plus two ps calls — a note for the log, not a
    // step the launch waits on. It never rejects, so nothing is left dangling.
    void describePortOwner(cdpPort).then((owner) => {
      console.warn(`[Browser] CDP port ${cdpPort} is held by another program's Chromium${owner}; using a headless Chromium of our own instead`);
    });
    return { where: "foreign" };
  }

  // The owner's own browser, open on its profile but not answering on the
  // port: starting the unit would only hand the start page to it as a stray
  // tab (a second browser cannot share the profile). Verify headless instead.
  if (!config.ownProfile && (await findClawboxBrowserPids(config)).length > 0) {
    console.warn(`[Browser] The owner's browser is open on ${config.profileDir} without CDP on port ${cdpPort}; using a headless Chromium of our own instead`);
    return { where: "unavailable" };
  }

  // systemd starts Chromium, not this server, so the start page has to be on
  // disk before the unit runs — the same write the manage route's "open" makes,
  // for the same reason (scripts/launch-browser.sh sources browser.env). Best
  // effort: a window on the wrong page still beats no window at all.
  try {
    await writeBrowserLaunchEnv(await getBrowserStartUrl());
  } catch (err) {
    console.warn("[Browser] could not write the browser launch environment:", err instanceof Error ? err.message : err);
  }

  try {
    await exec("/usr/bin/sudo", ["/usr/bin/systemctl", "start", "clawbox-browser.service"], { timeout: 5000 });
  } catch (err) {
    console.warn("[Browser] systemctl start clawbox-browser.service failed:", err instanceof Error ? err.message : err);
  }

  // 6 × 1 s = 6 s max — agent UX matters more than slack for a slow cold
  // start. systemctl already returned, so Chromium is launching now; if
  // it's not up in 6 s it's wedged.
  for (let i = 0; i < 6; i++) {
    await new Promise((resolve) => setTimeout(resolve, 1000));
    const next = await desktopCdpState(config);
    if (next.state === "ours") return { where: "desktop", attach: next.attach };
  }

  console.warn(`[Browser] Desktop Chromium did not come up on CDP port ${cdpPort}; using a headless Chromium of our own instead`);
  return { where: "unavailable" };
}

async function getPlaywright() {
  try {
    return await import("playwright");
  } catch {
    throw new Error("Playwright not installed. Run: bunx playwright install chromium");
  }
}

/** Attach to the desktop Chromium over CDP, once, and keep the handle. */
async function getDesktopBrowser(attach: DesktopAttach): Promise<import("playwright").Browser> {
  if (desktopBrowser?.isConnected()) return desktopBrowser;
  if (desktopBrowserPromise) return desktopBrowserPromise;

  const { endpoint, origin } = attach;
  desktopBrowserPromise = (async () => {
    const pw = await getPlaywright();
    try {
      // 30 s matches Playwright's own default — previously 10 s to fail fast
      // against the Bun-WS hang, which is no longer relevant now that we
      // run under Node.
      const browser = await pw.chromium.connectOverCDP(endpoint, {
        timeout: 30_000,
        // Chromium gates the CDP WebSocket upgrade on Origin against
        // --remote-allow-origins (pinned to this exact value in
        // scripts/launch-browser.sh). Send a matching Origin so our automation
        // connects while a rebound web page's own origin is rejected — closing
        // the CDP DNS-rebinding takeover. Keep this byte-identical to the flag.
        // None for the owner's own browser (desktopCdpState): it was started
        // without that flag, so it refuses every Origin, a rebound page's too.
        ...(origin ? { headers: { Origin: origin } } : {}),
      });
      browser.on("disconnected", () => {
        if (desktopBrowser === browser) desktopBrowser = null;
        // Also drop a stale in-flight promise so a disconnect that races
        // with another caller doesn't hand out a promise for a dead browser.
        desktopBrowserPromise = null;
        console.log("[Browser] Shared CDP connection disconnected; will reconnect on next launch");
      });
      desktopBrowser = browser;
      desktopEndpoint = endpoint;
      return browser;
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      console.error(`[Browser] connectOverCDP(${endpoint}) failed:`, msg);
      throw new Error(`Failed to attach to desktop Chromium via CDP at ${endpoint}: ${msg}`);
    } finally {
      desktopBrowserPromise = null;
    }
  })();

  return desktopBrowserPromise;
}

/**
 * A refusal the caller can act on, rather than a launch stack trace.
 *
 * `chromium_not_installed` is the code `browser/manage` already answers and
 * the wizard, `browser-actions.ts` and all ten locales already word — so a
 * missing runtime says the same sentence whichever door it is met at.
 */
class BrowserUnavailableError extends Error {
  constructor(readonly code: "chromium_not_installed", message: string) {
    super(message);
    this.name = "BrowserUnavailableError";
  }
}

/** The session's own tab is gone: answered 410, the session already dropped. */
class BrowserTabClosedError extends Error {
  constructor() {
    super("Browser tab was closed");
    this.name = "BrowserTabClosedError";
  }
}

/**
 * Put the session's OWN tab in front before it is captured.
 *
 * The desktop browser is the owner's too, and its foremost tab can be anything
 * they are reading. A capture is only ever taken of the page the session
 * opened — and a tab the owner (or the page itself) closed is not quietly
 * replaced by whatever is in front now: the session is dropped and the caller
 * is told, so it opens a new tab instead of reporting a page it never opened.
 * A closed page is told the same way in the headless browser, whose pages
 * close with it when it exits: a dead session that answered 200 with no
 * picture would be kept, and every later capture would come back empty. Only
 * the desktop has anybody else's tabs to raise the page above.
 */
async function frontSessionTab(
  page: import("playwright").Page,
  sessionId: string,
  kind: BrowserKind,
): Promise<void> {
  if (page.isClosed()) {
    dropSession(sessionId);
    throw new BrowserTabClosedError();
  }
  if (kind === "desktop") await page.bringToFront().catch(() => {});
}


/** Launch a headless Chromium of our own, once, and keep the handle. */
async function getOwnBrowser(): Promise<import("playwright").Browser> {
  if (ownBrowser?.isConnected()) return ownBrowser;
  if (ownBrowserPromise) return ownBrowserPromise;

  // Held in a local and compared before every clear. `closeOwnedBrowserIfIdle`
  // does not await `browser.close()`, so a request arriving in that window
  // starts launch B while A is still closing — and A's `disconnected` handler
  // (or its own `finally`) would then throw B's promise away, leaving the next
  // caller to start a third browser nobody closes.
  let launch: Promise<import("playwright").Browser> | null = null;
  launch = (async () => {
    const pw = await getPlaywright();
    try {
      // Explicit executable: Playwright's own lookup has answered "" inside
      // the standalone server, while the runtime sits in ~/.cache/ms-playwright.
      // No runtime at all is a stated refusal, not a launch that throws
      // whatever Playwright's default lookup happens to say.
      const executablePath = findPlaywrightChromium();
      if (!executablePath) {
        throw new BrowserUnavailableError(
          "chromium_not_installed",
          "Chromium is not installed on this box, so there is no browser to verify anything in.",
        );
      }
      const browser = await pw.chromium.launch({ headless: true, args: chromiumSandboxArgs(), executablePath });
      browser.on("disconnected", () => {
        if (ownBrowser === browser) ownBrowser = null;
        if (ownBrowserPromise === launch) ownBrowserPromise = null;
      });
      ownBrowser = browser;
      return browser;
    } finally {
      if (ownBrowserPromise === launch) ownBrowserPromise = null;
    }
  })();
  ownBrowserPromise = launch;

  return launch;
}

/**
 * The browser a session is opened on, and which one that turned out to be.
 *
 * The owner's switch is read HERE, for every session: it is the Coding Agent's
 * "verify your work on my screen" preference (ON when the key is absent), and
 * a run that started before the owner flipped it must not go on driving a
 * window they just asked to be left alone.
 *
 * Wanting the screen is not the same as getting it. Somebody else's Chromium
 * on the CDP port, or a desktop launch that never comes up, both leave the
 * headless browser as the only way to verify anything — and failing the whole
 * call instead would cost the run its verification for a window it does not
 * need. So we fall back, and the answer names the browser that served it.
 */
async function acquireBrowser(): Promise<{ browser: import("playwright").Browser; kind: BrowserKind }> {
  if (await getRealBrowser()) {
    const config = await readDesktopBrowserConfig();
    // A handle on a port the owner has since moved away from is set aside,
    // not closed: it is attached to somebody's window.
    if (desktopBrowser && desktopEndpoint !== cdpEndpoint(config)) desktopBrowser = null;
    // A handle we already hold is proof the window is up: skip the probe (two
    // round trips, one of them a WebSocket upgrade) on every session but the
    // first.
    const held = desktopBrowser?.isConnected() || desktopBrowserPromise;
    const found = held ? null : await ensureDesktopBrowserRunning(config);
    if (held || found?.where === "desktop") {
      try {
        const attach = found?.where === "desktop" ? found.attach : { endpoint: cdpEndpoint(config), origin: cdpEndpoint(config) };
        return { browser: await getDesktopBrowser(attach), kind: "desktop" };
      } catch (err) {
        console.warn("[Browser] the desktop Chromium could not be driven; using a headless Chromium of our own instead:", err instanceof Error ? err.message : err);
      }
    }
  }
  return { browser: await getOwnBrowser(), kind: "headless" };
}

/** A run's own browser: the process, and the way to open one more page in it. */
interface RunBrowserHandle extends RunBrowser {
  context: import("playwright").BrowserContext;
  newPage(): Promise<import("playwright").Page>;
}

/**
 * The display and X authority the window on the box's screen uses: the same
 * answer scripts/launch-browser.sh gives — the state file the VNC unit writes
 * outranks the environment, and :99 is the default.
 */
function screenEnv(): Record<string, string> {
  let file: Record<string, string> = {};
  try {
    file = parseBrowserEnv(fs.readFileSync(path.join(os.homedir(), ".cache", "clawbox", "vnc-display.env"), "utf-8"));
  } catch { /* no state file yet: the environment, then :99 */ }
  const env: Record<string, string> = {};
  for (const [key, value] of Object.entries(process.env)) if (value !== undefined) env[key] = value;
  env.DISPLAY = file.CLAWBOX_VNC_DISPLAY || process.env.CLAWBOX_VNC_DISPLAY || ":99";
  const auth = file.CLAWBOX_VNC_XAUTHORITY || process.env.CLAWBOX_VNC_XAUTHORITY;
  if (auth) env.XAUTHORITY = auth;
  env.DBUS_SESSION_BUS_ADDRESS = "disabled:";
  return env;
}

/**
 * Start a browser process for one run, on an empty temporary profile. The
 * owner's switch decides what it is, as it does for the shared browser: ON a
 * visible window on the box's screen (the owner's configured browser, else the
 * full Chromium), OFF the headless one. Playwright talks to it over a pipe, so
 * no port is taken, and the pipe closing is what ends it if the server dies.
 */
async function startRunBrowser(runId: string, visible: boolean): Promise<RunBrowserHandle> {
  const pw = await getPlaywright();
  const executablePath = visible
    ? (await readDesktopBrowserConfig()).executable ?? findPlaywrightChromium(undefined, { preferHeadless: false })
    : findPlaywrightChromium();
  if (!executablePath) {
    throw new BrowserUnavailableError("chromium_not_installed", "Chromium is not installed on this box, so there is no browser to verify anything in.");
  }
  const sandboxArgs = chromiumSandboxArgs();
  const profileDir = await makeRunBrowserProfileDir();
  let context: import("playwright").BrowserContext;
  try {
    context = await pw.chromium.launchPersistentContext(profileDir, {
      headless: !visible,
      executablePath,
      args: sandboxArgs,
      // Playwright's default is off: on wherever launch-browser.sh keeps it on.
      chromiumSandbox: sandboxArgs.length === 0,
      // A window fills what it is given, as the desktop browser's tabs do.
      ...(visible ? { viewport: null, env: screenEnv() } : {}),
    });
  } catch (err) {
    await removeRunBrowserProfileDir(profileDir);
    throw err;
  }
  // The blank page the browser opens with is the run's first page.
  let spare: import("playwright").Page | undefined = context.pages()[0];
  // Only the pages handed out count, not a tab the site opened itself: no session
  // drives or closes that one, so it must not keep the browser and its slot.
  const handedOut = new Set<import("playwright").Page>();
  // Pages being opened count as open, so a page closing beside them cannot make the browser look idle.
  let opening = 0;
  const handle: RunBrowserHandle = {
    kind: visible ? "desktop" : "headless",
    context,
    pageCount: () => [...handedOut].filter((page) => !page.isClosed()).length + opening,
    newPage: async () => {
      opening += 1;
      try {
        const page = spare && !spare.isClosed() ? spare : await context.newPage();
        spare = undefined;
        handedOut.add(page);
        // Closed by hand, no action says so: the last one takes the browser with it.
        page.on("close", () => void closeRunBrowserIfIdle(runId));
        return page;
      } finally {
        opening -= 1;
      }
    },
    close: async () => {
      await context.close().catch(() => {});
      await removeRunBrowserProfileDir(profileDir);
    },
  };
  // The window closed by hand, or the process died: nothing is left to close.
  context.on("close", () => {
    forgetRunBrowser(runId, handle);
    void removeRunBrowserProfileDir(profileDir);
  });
  console.log(`[Browser] a run's own ${visible ? "visible" : "headless"} browser started`);
  return handle;
}

interface DownloadablePage {
  on?: (event: "download", handler: (d: { suggestedFilename(): string; saveAs(path: string): Promise<void> }) => void) => void;
}
const downloadHooked = new WeakSet<object>();
let downloadCounter = 0;

/**
 * A file the page downloads lands in the ACTIVE run's evidence folder.
 *
 * Seen on run-q76516xd: the app's "Download CSV" worked, but the file never
 * reached disk — the verification browser has nowhere to put a download and
 * no prompt a page-driving tool can answer, so the run could only assert the
 * CSV's content from unit tests. Saving it beside the screenshots makes the
 * export something the run (and the owner) can open. No run active: the
 * download is left to the browser as before.
 */
function installDownloadCapture(page: DownloadablePage, ownerRunId?: string | null): void {
  if (typeof page.on !== "function" || downloadHooked.has(page)) return;
  downloadHooked.add(page);
  page.on("download", (download) => {
    const runId = ownerRunId ?? activeRunId();
    if (!runId) return;
    const safe = download.suggestedFilename().replace(/[^A-Za-z0-9._-]+/g, "_").slice(0, 80) || "download";
    downloadCounter += 1;
    const target = path.join(ensureArtifactsDir(runId), `download-${String(downloadCounter).padStart(3, "0")}-${safe}`);
    download.saveAs(target)
      // `target` says everything this record needs to say, the run included:
      // the folder in it IS the run, and `artifactsDir` built that folder from
      // an id REBUILT out of its alphabet by `safeRunId`, not from the
      // caller's own string. It still goes through the box's log sanitiser,
      // because the FILENAME half came off the wire — a server chooses
      // `suggestedFilename`. One value, one line.
      //
      // The id is deliberately NOT logged a second time beside it. It said
      // nothing the path does not, and as the caller's string rather than the
      // rebuilt one it was the single value at this sink that CodeQL still
      // traced back to `req.json()` (alert 566, js/log-injection).
      .then(() => console.log(`[Browser] download saved to ${logSafe(target)}`))
      .catch((err: unknown) => console.warn("[Browser] download not saved:", err instanceof Error ? err.message : err));
  });
}

export async function POST(req: Request) {
  try {
    const body = await req.json();
    const { action, sessionId } = body;
    const requestedRunId = body.codingRunId;
    if (requestedRunId !== undefined && (typeof requestedRunId !== "string" || !/^run-[a-z0-9]{8}$/.test(requestedRunId) || !liveBrowserRun(requestedRunId))) {
      return NextResponse.json({ error: "Coding run is not active" }, { status: 400 });
    }

    if (action === "launch") {
      // A launch that names its run gets a browser of that run only; over the
      // cap, or when it cannot start, it is the shared browser as before. One
      // that names none — the assistant, the owner — is always the shared one.
      const visible = requestedRunId ? await getRealBrowser() : false;
      let runBrowser = requestedRunId ? await acquireRunBrowser(requestedRunId, () => startRunBrowser(requestedRunId, visible)) : null;
      // The run may have settled while its browser was starting up, after the
      // runner's own close found nothing to close yet.
      if (runBrowser && !liveBrowserRun(requestedRunId!)) {
        await closeRunBrowser(requestedRunId!);
        return NextResponse.json({ error: "Coding run is not active" }, { status: 400 });
      }
      // The owner switched the screen off since this run's window opened: no new
      // page goes there. It opens in the shared headless browser instead.
      if (runBrowser?.kind === "desktop" && !visible) runBrowser = null;
      const shared = runBrowser ? null : await acquireBrowser();
      const kind: BrowserKind = runBrowser?.kind ?? shared!.kind;
      const context = runBrowser?.context ?? shared!.browser.contexts()[0] ?? await shared!.browser.newContext();
      if (!context) {
        throw new Error("Desktop Chromium did not expose a browser context");
      }

      // A run gets a page of its OWN. Borrowing `pages().at(-1)` meant a
      // delegated run drove whatever the owner was reading and the idle sweep
      // then closed that tab; with a page per run, closeSessionsForRun ends
      // exactly what the run opened and never the owner's. That page — the
      // one newPage() hands back here — is the ONLY page this session ever
      // captures: a run's page is never picked from `pages()`, whose last
      // entry on the desktop is whatever tab happens to be in front.
      const runId = requestedRunId ?? activeRunId();
      // The same goes for every session on the DESKTOP browser, run or not:
      // it is the owner's browser too, so the last page in it may be the tab
      // they are reading. The assistant opens a tab of its own and closes only
      // that. Our own headless browser has no owner to step on, and reusing
      // its one page keeps it from collecting blank tabs.
      const ownPage = Boolean(runId) || kind === "desktop";
      // A run's browser that cannot open a page (it has died) is dropped, so the next launch starts afresh.
      const page = runBrowser ? await runBrowser.newPage().catch(async (err) => { await closeRunBrowserIfIdle(requestedRunId!); throw liveBrowserRun(requestedRunId!) ? err : new RunEndedError(); }) : ownPage ? await context.newPage() : (context.pages().at(-1) ?? await context.newPage());
      try {
        await installNavGuard(page as unknown as GuardablePage, runId);
        installDownloadCapture(page as unknown as DownloadablePage, runId);
        await page.bringToFront().catch(() => {});

        const { url } = body;
        if (url) {
          const nav = await resolveNavUrl(url, runId);
          if (!nav.ok) {
            // A page opened for this run and never registered is a tab nothing
            // would ever close — the sweep only knows sessions.
            if (ownPage) await page.close().catch(() => {});
            if (runBrowser) await closeRunBrowserIfIdle(requestedRunId!);
            return NextResponse.json({ error: nav.error }, { status: 400 });
          }
          await page.goto(nav.url, { waitUntil: "domcontentloaded", timeout: 15000 }).catch(() => {});
        }

        // The run may have settled while this launch was starting (the runner's
        // close found no session yet): its page must not outlive it.
        if (requestedRunId && !liveBrowserRun(requestedRunId)) {
          // The browser is taken before anything is awaited: a run resumed meanwhile may have a new one.
          const browserClosed = runBrowser ? closeRunBrowser(requestedRunId) : null;
          if (ownPage) await page.close().catch(() => {});
          await browserClosed;
          return NextResponse.json({ error: "Coding run is not active" }, { status: 400 });
        }
      } catch (err) {
        // Never registered, so nothing would close it: not the page, nor a browser it was the last in.
        if (ownPage) await page.close().catch(() => {});
        if (runBrowser) await closeRunBrowserIfIdle(requestedRunId!);
        // The run settling closes its browser under this launch: that is no server fault.
        if (requestedRunId && !liveBrowserRun(requestedRunId)) throw new RunEndedError();
        throw err;
      }

      // `requestedRunId`, not `runId`: a launch tagged with the active run
      // because it named none is not the run's own — see BrowserSession.
      const id = openSession(page, runId, kind, requestedRunId ?? null, Boolean(runBrowser));

      await frontSessionTab(page, id, kind);
      const screenshot = await page.screenshot({ type: "png", timeout: SCREENSHOT_TIMEOUT_MS }).catch(() => null);

      return NextResponse.json({
        sessionId: id,
        url: page.url(),
        title: await page.title().catch(() => ""),
        screenshot: screenshot ? screenshot.toString("base64") : null,
        // Which Chromium answered. On by default is the desktop one, so a
        // "headless" here is the caller's only sign that the screen it was
        // told to verify on was not available — see acquireBrowser.
        browser: kind,
      });
    }

    // All other actions require a session
    const session = typeof sessionId === "string" ? getSession<import("playwright").Page>(sessionId) : null;
    if (!session) {
      return NextResponse.json({ error: "No active browser session" }, { status: 400 });
    }

    // Against the id the session was LAUNCHED with, not the run it was tagged
    // with: a page the assistant or the owner opened while this run was live
    // is not the run's to drive or capture. A page in a run's own browser is
    // only that run's: a request that names no run may not use it either.
    if ((requestedRunId !== undefined || session.inRunBrowser) && session.codingRunId !== requestedRunId) {
      return NextResponse.json({ error: "Browser session belongs to another run" }, { status: 403 });
    }
    touchSession(sessionId as string);
    const { page } = session;
    // Every capture below is of this session's own tab, raised first.
    const front = () => frontSessionTab(page, sessionId as string, session.browser);

    const respond = async (skipScreenshot = false) => {
      if (!skipScreenshot) await front();
      const screenshot = skipScreenshot ? null : await page.screenshot({ type: "png", timeout: SCREENSHOT_TIMEOUT_MS }).catch(() => null);
      return {
        url: page.url(),
        title: await page.title().catch(() => ""),
        screenshot: screenshot ? screenshot.toString("base64") : null,
        canGoBack: await page.evaluate(() => window.history.length > 1).catch(() => false),
        // Every answer, not only the launch: a caller that reconnects to a
        // session it did not open — or one whose model kept nothing from the
        // launch reply — can still tell whether the owner is watching this.
        browser: session.browser,
      };
    };

    // The screenshot's written description, for callers whose model cannot
    // see images (coding-agent runs pass describe:true). The description is
    // produced from its own JPEG capture a moment after the PNG, so on an
    // animating page the two frames can differ slightly; a failed description
    // is an answer, not an error, and the caller degrades to the title.
    const describeReply = async (reply: Awaited<ReturnType<typeof respond>>) => {
      if (!reply.screenshot) {
        return { ...reply, description: null, descriptionError: "could not capture the page" };
      }
      // Described from a q60 JPEG re-capture, not the PNG: the vision round
      // trip scales with upload size (measured on this box: a full PNG frame
      // ~10-30 s, the same frame as a small JPEG ~3 s), while the PNG in
      // `reply` stays what the caller archives into the evidence folder.
      await front();
      const jpeg = await page.screenshot({ type: "jpeg", quality: 60, timeout: SCREENSHOT_TIMEOUT_MS }).catch(() => null);
      const described = jpeg
        ? await describeImage(jpeg.toString("base64"), undefined, "image/jpeg")
        : await describeImage(reply.screenshot);
      return { ...reply, description: described.text, descriptionError: described.error, vision: described.vision };
    };
    const finish = async () => {
      const reply = await respond();
      return body.describe === true ? describeReply(reply) : reply;
    };

    const validCoord = (n: unknown): n is number => typeof n === "number" && Number.isFinite(n);

    switch (action) {
      case "navigate": {
        const { url } = body;
        if (!url) return NextResponse.json({ error: "URL required" }, { status: 400 });
        await installNavGuard(page as unknown as GuardablePage, session.runId);
        const nav = await resolveNavUrl(url, session.runId);
        if (!nav.ok) return NextResponse.json({ error: nav.error }, { status: 400 });
        await page.goto(nav.url, { waitUntil: "domcontentloaded", timeout: 15000 }).catch(() => {});
        return NextResponse.json(await finish());
      }

      case "click": {
        const { x, y } = body;
        if (!validCoord(x) || !validCoord(y)) return NextResponse.json({ error: "Invalid coordinates" }, { status: 400 });
        await page.mouse.click(x, y);
        await page.waitForTimeout(300);
        return NextResponse.json(await respond());
      }

      case "dblclick": {
        const { x, y } = body;
        if (!validCoord(x) || !validCoord(y)) return NextResponse.json({ error: "Invalid coordinates" }, { status: 400 });
        await page.mouse.dblclick(x, y);
        await page.waitForTimeout(300);
        return NextResponse.json(await respond());
      }

      case "scroll": {
        const { x, y, deltaX, deltaY } = body;
        if (!validCoord(x) || !validCoord(y)) return NextResponse.json({ error: "Invalid coordinates" }, { status: 400 });
        await page.mouse.move(x, y);
        await page.mouse.wheel(validCoord(deltaX) ? deltaX : 0, validCoord(deltaY) ? deltaY : 0);
        await page.waitForTimeout(200);
        return NextResponse.json(await respond());
      }

      case "hover": {
        const { x, y } = body;
        if (!validCoord(x) || !validCoord(y)) return NextResponse.json({ error: "Invalid coordinates" }, { status: 400 });
        await page.mouse.move(x, y);
        // No screenshot for hover — too frequent
        return NextResponse.json({ ok: true, browser: session.browser });
      }

      case "keydown": {
        const { key } = body;
        if (typeof key !== "string" || key.length === 0) {
          return NextResponse.json({ error: "key required" }, { status: 400 });
        }
        const pwKey = KEY_MAP[key] || key;
        // Single printable character → type it; special key → press it. A
        // key name Playwright doesn't recognise makes press() throw — treat
        // that as a client error rather than letting it become a raw 500.
        try {
          if (pwKey.length === 1 && !KEY_MAP[key]) {
            await page.keyboard.type(pwKey);
          } else {
            await page.keyboard.press(pwKey);
          }
        } catch {
          return NextResponse.json({ error: `Unknown key: ${key}` }, { status: 400 });
        }
        await page.waitForTimeout(100);
        return NextResponse.json(await respond());
      }

      case "type": {
        const { text } = body;
        if (!text) return NextResponse.json({ error: "Text required" }, { status: 400 });
        await page.keyboard.type(text, { delay: 30 });
        return NextResponse.json(await respond());
      }

      case "fill": {
        // One call per field: focus, clear, set — instead of a click, a
        // select-all and a keystroke-by-keystroke type. A coding run spent
        // its whole step budget on Tab/keypress navigation (run-9xy2j8qk).
        const { selector, text } = body;
        if (typeof selector !== "string" || !selector.trim()) {
          return NextResponse.json({ error: "Selector required" }, { status: 400 });
        }
        if (typeof text !== "string") return NextResponse.json({ error: "Text required" }, { status: 400 });
        try {
          await page.fill(selector, text, { timeout: 5000 });
        } catch (err) {
          return NextResponse.json(
            { error: `Could not fill "${selector.slice(0, 80)}": ${err instanceof Error ? err.message.split("\n")[0] : String(err)}` },
            { status: 404 },
          );
        }
        return NextResponse.json(await respond());
      }

      case "back":
        await page.goBack({ waitUntil: "domcontentloaded", timeout: 10000 }).catch(() => {});
        return NextResponse.json(await respond());

      case "forward":
        await page.goForward({ waitUntil: "domcontentloaded", timeout: 10000 }).catch(() => {});
        return NextResponse.json(await respond());

      case "refresh":
        await page.reload({ waitUntil: "domcontentloaded", timeout: 10000 }).catch(() => {});
        return NextResponse.json(await respond());

      case "screenshot":
        return NextResponse.json(await finish());

      case "describe":
        // screenshot with the description forced — kept as its own action so
        // a caller can ask for a described look without knowing the flag.
        return NextResponse.json(await describeReply(await respond()));

      case "close":
        // Close the session's page, not the shared Browser — leaving CDP
        // attached means the next tool call skips the 5-10 s reconnect.
        // A Chromium of our OWN is the exception: nobody else sees it.
        await closeSession(sessionId as string);
        closeOwnedBrowserIfIdle();
        return NextResponse.json({ ok: true, browser: session.browser });

      default:
        return NextResponse.json({ error: `Unknown action: ${action}` }, { status: 400 });
    }
  } catch (err) {
    // A box with no Chromium is not a server fault: it is a state the caller
    // can fix, and the code is the one every other surface already words.
    if (err instanceof BrowserUnavailableError) {
      return NextResponse.json({ error: err.message, code: err.code }, { status: 400 });
    }
    // The run ended while its browser was starting; the browser is already closed.
    if (err instanceof RunEndedError) {
      return NextResponse.json({ error: err.message }, { status: 400 });
    }
    // Gone, not failed: the caller's next step is a new tab, not a retry.
    if (err instanceof BrowserTabClosedError) {
      return NextResponse.json({ error: err.message }, { status: 410 });
    }
    const message = err instanceof Error ? err.message : "Internal error";
    return NextResponse.json({ error: message }, { status: 500 });
  }
}
