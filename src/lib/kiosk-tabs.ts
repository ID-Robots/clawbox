/**
 * The tabs of the KIOSK Chrome — the one on the laptop's physical display.
 *
 * On the x64 laptop the display runs GDM autologin → cage → Chrome for Testing
 * on the ClawBox desktop (`/usr/local/bin/clawbox-kiosk-browser`). The desktop
 * opens a few pages TOP-LEVEL — the Anthropic sign-in, the app store, VNC —
 * with `window.open(url, "_blank")`, which in that Chrome is a new tab in the
 * same window. In `--kiosk` there is no tab strip, so once such a page was up
 * there was no way back to the desktop; the kiosk therefore ran as a plain
 * window with a tab strip, which is not a kiosk. This module is the other half
 * of the fix: the desktop's own taskbar lists the kiosk's tabs and switches
 * between them, so Chrome can hide its own.
 *
 * It speaks Chrome's DevTools HTTP endpoints — `/json/list`, `PUT /json/new`,
 * `/json/activate/<id>`, `/json/close/<id>` — on the loopback port
 * `scripts/x64-migration/kiosk/install-kiosk-tabs.sh` gives the launcher
 * (`CLAWBOX_KIOSK_CDP_PORT`, default 18801; the VNC browser's is 18800 unless
 * the owner configured another — `src/lib/desktop-browser-config.ts` — and is
 * never dialled from here). No WebSocket, no Playwright: the four HTTP calls
 * are all this needs.
 *
 * A box with no kiosk — every Jetson, a dev machine — never dials the port at
 * all (`kioskConfigured`), and the laptop before its reboot picked the flags
 * up has nothing on it. Both are `available: false`, never an error: the
 * taskbar reads it as "draw nothing", and a route that answered 500 for the
 * normal state of most boxes would fill the log.
 */
import fs from "fs";
import { envPort } from "./port-probe";
import { kioskConfigured, kioskEnvFile, type EnvLike } from "./kiosk-env";
import { readDesktopBrowserConfig } from "./desktop-browser-config";

export { KIOSK_ENV_FILE, kioskConfigured, kioskEnvFile, type EnvLike } from "./kiosk-env";

export interface KioskTab {
  id: string;
  title: string;
  url: string;
  favicon: string;
  /** The ClawBox desktop itself (or a page of it), as opposed to a page it opened. */
  isDesktop: boolean;
}

export interface KioskTabs {
  available: boolean;
  tabs: KioskTab[];
}

export const DEFAULT_KIOSK_URL = "http://localhost:3005/";
export const DEFAULT_KIOSK_CDP_PORT = 18801;
/**
 * Each HTTP call's ceiling. A live Chrome answers these in single-digit
 * milliseconds; a closed port refuses at once. The timeout is for the one case
 * in between — a Chrome mid-crash-restart holding the socket — and the taskbar
 * polls this every two seconds, so it must never wait long.
 */
export const CDP_TIMEOUT_MS = 1500;

/** CDP target ids are hex; anything else never reaches a URL path. */
const TAB_ID_RE = /^[A-Za-z0-9_-]{1,128}$/;
/** The kiosk extension's start page: `chrome-extension://<id>/newtab.html`, with or without a query/hash. */
const START_PAGE_RE = /^chrome-extension:\/\/[a-p]{32}\/newtab\.html(?:[?#]|$)/;

export function kioskCdpPort(env: EnvLike = process.env): number {
  return envPort(env.CLAWBOX_KIOSK_CDP_PORT, DEFAULT_KIOSK_CDP_PORT);
}

/**
 * The kiosk's endpoint, or null when the desktop (VNC) browser has been put on
 * the same port (CLAWBOX_BROWSER_CDP_PORT). What answers there is then the
 * desktop browser, and taking it for the kiosk would list its tabs and send
 * the owner's sign-in pages to a screen nobody sees — the mistake
 * kioskConfigured() exists to prevent.
 */
async function cdpEndpoint(): Promise<string | null> {
  const port = kioskCdpPort();
  if (port === (await readDesktopBrowserConfig()).cdpPort) return null;
  return `http://127.0.0.1:${port}`;
}

const KIOSK_URL_LINE_RE = /^\s*(?:export\s+)?CLAWBOX_KIOSK_URL\s*=\s*(.*)$/;

/**
 * `CLAWBOX_KIOSK_URL` out of the launcher's EnvironmentFile (the shape
 * `edition-source.ts` reads): `KEY=value`, optional `export`, optional
 * surrounding quotes.
 */
export function parseKioskEnv(raw: string): string | null {
  for (const line of raw.split(/\r?\n/)) {
    const match = KIOSK_URL_LINE_RE.exec(line);
    if (!match) continue;
    let value = match[1].trim();
    if (
      (value.startsWith('"') && value.endsWith('"') && value.length >= 2) ||
      (value.startsWith("'") && value.endsWith("'") && value.length >= 2)
    ) {
      value = value.slice(1, -1);
    }
    return value.trim() || null;
  }
  return null;
}

/**
 * The URL the kiosk was launched on. `CLAWBOX_KIOSK_URL` from the env first
 * (tests, a box that exports it), then the launcher's own env file, then the
 * default. Anything that is not http(s) falls back to the default rather than
 * making every tab "not the desktop".
 */
export function readKioskUrl(env: EnvLike = process.env): string {
  const candidates: (string | null | undefined)[] = [env.CLAWBOX_KIOSK_URL];
  try {
    candidates.push(parseKioskEnv(fs.readFileSync(/* turbopackIgnore: true */ kioskEnvFile(env), "utf-8")));
  } catch {
    // No kiosk.env: not a kiosk box, or one whose launcher takes the default.
  }
  for (const c of candidates) {
    if (!c) continue;
    try {
      const u = new URL(c);
      if (u.protocol === "http:" || u.protocol === "https:") return u.href;
    } catch {
      // Not a URL; try the next source.
    }
  }
  return DEFAULT_KIOSK_URL;
}

/**
 * The desktop SHELL's own pages: the ones the kiosk tab itself lands on. The
 * desktop root, sign-in, the setup wizard, the update lock screen and the
 * subscription portal. Everything else on the origin — `/app/<id>` ("Open in
 * new tab", the Browser app's `/app/vnc` fallback), `/apps/<id>/` and
 * `/setup-api/webapps?app=` (a webapp with `launch: "window"`) — is a page the
 * desktop OPENED, top-level, and in `--kiosk` a tab the taskbar did not list
 * would be one with no way back.
 */
const SHELL_PATH_RE = /^\/(?:(?:login|setup|updating|portal)(?:\/.*)?)?$/;

/**
 * Is `url` the ClawBox desktop, as opposed to a page the desktop opened?
 *
 * Same origin as the kiosk URL AND one of the shell's own pages. `/login` and
 * the rest count as the desktop because the kiosk tab itself lands on them,
 * and listing the kiosk tab as something to switch to would be circular.
 */
export function isDesktopUrl(url: string, kioskUrl: string): boolean {
  let u: URL;
  let k: URL;
  try {
    u = new URL(url);
    k = new URL(kioskUrl);
  } catch {
    return false;
  }
  if (u.origin !== k.origin) return false;
  return SHELL_PATH_RE.test(u.pathname);
}

interface CdpTarget {
  id?: unknown;
  type?: unknown;
  title?: unknown;
  url?: unknown;
  faviconUrl?: unknown;
}

async function cdpFetch(path: string, method: "GET" | "PUT" = "GET"): Promise<Response | null> {
  const endpoint = await cdpEndpoint();
  if (!endpoint) return null;
  try {
    return await fetch(`${endpoint}${path}`, {
      method,
      signal: AbortSignal.timeout(CDP_TIMEOUT_MS),
      cache: "no-store",
    });
  } catch {
    return null;
  }
}

function tabFromTarget(t: CdpTarget, kioskUrl: string): KioskTab | null {
  // Extension pages, service workers and iframes are targets too; a tab is a
  // `page` on http(s). `about:blank` (a tab still loading its URL) is kept so
  // a page that was just opened shows up at once rather than a poll later,
  // and so is the kiosk extension's own start page (kiosk/extension/
  // newtab.html, where the bar's "+" lands) — the one extension page that
  // is a tab the owner is looking at.
  if (t.type !== "page" || typeof t.id !== "string" || typeof t.url !== "string") return null;
  if (!TAB_ID_RE.test(t.id)) return null;
  if (!/^(https?:|about:blank)/.test(t.url) && !START_PAGE_RE.test(t.url)) return null;
  return {
    id: t.id,
    title: typeof t.title === "string" ? t.title : "",
    url: t.url,
    favicon: typeof t.faviconUrl === "string" && /^https?:/.test(t.faviconUrl) ? t.faviconUrl : "",
    isDesktop: isDesktopUrl(t.url, kioskUrl),
  };
}

/** Every open PAGE of the kiosk Chrome, or `available: false` when nothing answers. */
export async function listKioskTabs(): Promise<KioskTabs> {
  if (!kioskConfigured()) return { available: false, tabs: [] };
  const kioskUrl = readKioskUrl();
  const res = await cdpFetch("/json/list");
  if (!res || !res.ok) return { available: false, tabs: [] };
  let raw: unknown;
  try {
    raw = await res.json();
  } catch {
    return { available: false, tabs: [] };
  }
  if (!Array.isArray(raw)) return { available: false, tabs: [] };
  const tabs: KioskTab[] = [];
  for (const t of raw as CdpTarget[]) {
    const tab = tabFromTarget(t, kioskUrl);
    if (tab) tabs.push(tab);
  }
  return { available: true, tabs };
}

export type KioskAction =
  | { ok: true; available: true }
  | { ok: false; available: false }
  | { ok: false; available: true; error: string; code: string };

const UNAVAILABLE: KioskAction = { ok: false, available: false };

/** Open `url` as a new tab of the kiosk (it becomes the active one). http(s) only. */
export async function openKioskTab(url: string): Promise<KioskAction> {
  if (!kioskConfigured()) return UNAVAILABLE;
  let parsed: URL;
  try {
    parsed = new URL(url);
  } catch {
    return { ok: false, available: true, error: "Invalid URL", code: "invalid_url" };
  }
  if (parsed.protocol !== "http:" && parsed.protocol !== "https:") {
    return { ok: false, available: true, error: "Only http(s) pages can be opened", code: "invalid_url" };
  }
  // Chrome dropped GET for /json/new (it changes state); PUT is the verb now.
  const res = await cdpFetch(`/json/new?${encodeURIComponent(parsed.href)}`, "PUT");
  if (!res) return UNAVAILABLE;
  if (!res.ok) return { ok: false, available: true, error: `Chrome refused to open the page (${res.status})`, code: "cdp_error" };
  return { ok: true, available: true };
}

async function tabVerb(verb: "activate" | "close", id: string): Promise<KioskAction> {
  if (!kioskConfigured()) return UNAVAILABLE;
  if (!TAB_ID_RE.test(id)) return { ok: false, available: true, error: "Invalid tab id", code: "invalid_id" };
  const res = await cdpFetch(`/json/${verb}/${id}`);
  if (!res) return UNAVAILABLE;
  if (res.status === 404) return { ok: false, available: true, error: "No such tab", code: "not_found" };
  if (!res.ok) return { ok: false, available: true, error: `Chrome refused (${res.status})`, code: "cdp_error" };
  return { ok: true, available: true };
}

/** Bring tab `id` to the front. */
export function activateKioskTab(id: string): Promise<KioskAction> {
  return tabVerb("activate", id);
}

/** Close tab `id`. Closing the last tab ends Chrome; the launcher loop restarts it on the desktop. */
export function closeKioskTab(id: string): Promise<KioskAction> {
  return tabVerb("close", id);
}


/**
 * The whole screenshot exchange's ceiling once `/json/list` has answered:
 * connect, ask, and the PNG back. A live Chrome hands over a full-HD frame in
 * well under a second; anything slower is a Chrome that is not going to.
 */
export const KIOSK_SCREENSHOT_TIMEOUT_MS = 5_000;

/** A PNG's first eight bytes; also how src/lib/screenshot-frame-render.ts checks its picture. */
export const PNG_MAGIC = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);

/**
 * The kiosk's desktop tab out of a `/json/list` answer: the first `page` on
 * one of the desktop shell's own URLs. Chrome lists its targets most recently
 * activated first, so with more than one desktop tab this is the one the
 * owner was last on — the one that asked for the picture.
 */
export function pickDesktopTarget(raw: unknown, kioskUrl: string): string | null {
  if (!Array.isArray(raw)) return null;
  for (const t of raw as CdpTarget[]) {
    const tab = tabFromTarget(t, kioskUrl);
    if (tab?.isDesktop) return tab.id;
  }
  return null;
}

function cdpScreenshot(wsUrl: string): Promise<Buffer | null> {
  return new Promise((resolve) => {
    let ws: WebSocket;
    try {
      ws = new WebSocket(wsUrl);
    } catch {
      resolve(null);
      return;
    }
    let done = false;
    const finish = (png: Buffer | null) => {
      if (done) return;
      done = true;
      clearTimeout(timer);
      try {
        ws.close();
      } catch {
        // Already closing.
      }
      resolve(png);
    };
    const timer = setTimeout(() => finish(null), KIOSK_SCREENSHOT_TIMEOUT_MS);
    ws.addEventListener("open", () => {
      ws.send(JSON.stringify({ id: 1, method: "Page.captureScreenshot", params: { format: "png", fromSurface: true } }));
    });
    ws.addEventListener("message", (event) => {
      let msg: { id?: unknown; result?: { data?: unknown } };
      try {
        msg = JSON.parse(String(event.data));
      } catch {
        return;
      }
      // Events Chrome sends unasked carry no id; only our one reply counts.
      if (msg?.id !== 1) return;
      const data = msg.result?.data;
      const png = typeof data === "string" ? Buffer.from(data, "base64") : null;
      finish(png && png.subarray(0, PNG_MAGIC.length).equals(PNG_MAGIC) ? png : null);
    });
    ws.addEventListener("error", () => finish(null));
    ws.addEventListener("close", () => finish(null));
  });
}

/**
 * A real-pixel picture of the kiosk's desktop tab (TASK-2960), or null when
 * there is no kiosk, nothing answers, or it took too long. What the page
 * itself cannot read — a sandboxed web app's frame, a proxied /apps/<id>/
 * server app — is just pixels to Chrome's compositor.
 *
 * One `Page.captureScreenshot` over the tab's DevTools WebSocket (Node's
 * global WebSocket). The socket URL is rebuilt from the kiosk's own loopback
 * endpoint and the validated target id — never taken from the answer — so
 * nothing but the kiosk port is ever dialled, and never the desktop (VNC)
 * browser's (`cdpEndpoint`).
 */
export async function captureKioskDesktop(): Promise<Buffer | null> {
  if (!kioskConfigured() || typeof WebSocket === "undefined") return null;
  const endpoint = await cdpEndpoint();
  if (!endpoint) return null;
  const res = await cdpFetch("/json/list");
  if (!res || !res.ok) return null;
  let raw: unknown;
  try {
    raw = await res.json();
  } catch {
    return null;
  }
  const id = pickDesktopTarget(raw, readKioskUrl());
  if (!id) return null;
  return cdpScreenshot(`${endpoint.replace(/^http:/, "ws:")}/devtools/page/${id}`);
}
