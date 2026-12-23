/**
 * The screens the Agent Browser app can watch, and the tabs of the browser on
 * each (TASK-3885): the box's own screen (always first) and every extra VNC
 * screen registered in ~/.cache/clawbox/screens (scripts/vnc-screens.js, which
 * production-server.js reads for the live picture).
 *
 * WHO MAY: exactly the Remote Desktop rule, asked here as well as in the proxy
 * — a home box lets any signed-in person in, an organisation box only its
 * owner, and the assistant's MCP bearer nobody (it has no use for a screen's
 * password or a list of what the owner has open).
 *
 * WHAT THE CLIENT SEES: a screen's id, its label and whether it has a password.
 * Never a VNC port, a debugging port or a debugging URL: the client names a
 * screen by id and the server resolves it from the registry on every call. The
 * tabs come over the screen's own debugging port with plain HTTP — a list and
 * an activate — so no websocket address is ever read, let alone sent on.
 */

import { NextResponse } from "next/server";
import { verifyMcpBearer } from "@/lib/mcp-token";
import { personSession } from "@/lib/owner-session";
import { readOrgModeStrict } from "@/lib/org-mode-server";
import { ownerOnlyResponse, sessionRequiredResponse } from "@/lib/route-auth";
import { readDesktopBrowserConfig } from "@/lib/desktop-browser-config";
import { portOwnerPid } from "@/lib/cdp-probe";
import { isPortOpen } from "@/lib/port-probe";
import { runWindowPages } from "@/lib/browser-sessions";
import { findClawboxBrowserPids } from "@/lib/process-match";
import { MAIN_SCREEN_ID, findScreen, readScreens, screenPassword } from "../../scripts/vnc-screens.js";

export { MAIN_SCREEN_ID };

export interface ScreenInfo {
  id: string;
  /** The box's own screen: the client names it. */
  main: boolean;
  label: string;
  /** Epoch ms at which the screen says it ends, or null. */
  until: number | null;
  /** The picture needs a password, which `screenCredentials` hands to a person who may watch. */
  hasPassword: boolean;
}

export interface ScreenTab {
  /** Opaque: the browser's own target id, or `run:` plus a run page's session id. */
  id: string;
  title: string;
  url: string;
  /** The tab the browser last brought forward. */
  front: boolean;
  /** A page of a coding run's own visible browser, not the owner's. */
  run: boolean;
}

/** An id as the client may send it: checked against the registry, never used to build a path. */
const SCREEN_ID_SHAPE = /^[a-z0-9][a-z0-9_-]{0,31}$/;
const TAB_ID_SHAPE = /^[A-Za-z0-9:_-]{1,80}$/;
const PROBE_TIMEOUT_MS = 800;
const CDP_TIMEOUT_MS = 2_500;
const RUN_PAGE_TIMEOUT_MS = 800;
const MAX_TABS = 60;

/**
 * Refuse a request the Remote Desktop rule refuses: a person signed in, and on
 * an organisation box the owner (a member of staff is refused 403 — also when
 * the switch cannot be read). Null means go on.
 */
export async function refuseUnlessMayWatch(request: Request): Promise<NextResponse | null> {
  const who = await personSession(request);
  if (!who) {
    const bearer = request.headers.get("authorization");
    return bearer && verifyMcpBearer(bearer) ? ownerOnlyResponse() : sessionRequiredResponse();
  }
  if (who.isOwner) return null;
  return (await readOrgModeStrict()) === false ? null : ownerOnlyResponse();
}

async function mainCdpPort(): Promise<number> {
  return (await readDesktopBrowserConfig()).cdpPort;
}

/** The extra screens that are up, as the registry stands now. */
async function liveScreens(mainCdp: number) {
  const registered = readScreens({ reservedPorts: [mainCdp] });
  const up = await Promise.all(registered.map((s) => isPortOpen(s.vncPort, "127.0.0.1", PROBE_TIMEOUT_MS)));
  return registered.filter((_, i) => up[i]);
}

/** The main screen, then every extra screen whose VNC port answers. */
export async function listScreens(): Promise<ScreenInfo[]> {
  const extra = await liveScreens(await mainCdpPort());
  return [
    { id: MAIN_SCREEN_ID, main: true, label: "", until: null, hasPassword: false },
    ...extra.map((s) => ({ id: s.id, main: false, label: s.label, until: s.until, hasPassword: s.passwordFile !== null })),
  ];
}

/** A screen's debugging port, or null when the id names no screen that is up. */
async function cdpPortOf(screenId: string): Promise<number | null> {
  const mainCdp = await mainCdpPort();
  if (screenId === MAIN_SCREEN_ID) return mainCdp;
  if (!SCREEN_ID_SHAPE.test(screenId)) return null;
  const screen = findScreen(screenId, { reservedPorts: [mainCdp] });
  if (!screen) return null;
  return (await isPortOpen(screen.vncPort, "127.0.0.1", PROBE_TIMEOUT_MS)) ? screen.cdpPort : null;
}

interface CdpTarget {
  id?: unknown;
  type?: unknown;
  title?: unknown;
  url?: unknown;
}

const cap = (value: unknown, max: number) => (typeof value === "string" ? value.slice(0, max) : "");

/**
 * The real pages of the browser on a debugging port, most recently brought
 * forward first (the order Chromium lists them in). No extension page, no
 * DevTools window, no worker, no browser-internal popup. Null: nothing answers.
 */
async function pagesOnPort(port: number): Promise<ScreenTab[] | null> {
  let targets: unknown;
  try {
    const res = await fetch(`http://127.0.0.1:${port}/json/list`, { signal: AbortSignal.timeout(CDP_TIMEOUT_MS), cache: "no-store" });
    if (!res.ok) return null;
    targets = await res.json();
  } catch {
    return null;
  }
  if (!Array.isArray(targets)) return null;
  const tabs: ScreenTab[] = [];
  for (const target of targets as CdpTarget[]) {
    if (!target || target.type !== "page" || typeof target.id !== "string" || !TAB_ID_SHAPE.test(target.id)) continue;
    const url = cap(target.url, 2048);
    if (/^(devtools|chrome-extension):/i.test(url)) continue;
    tabs.push({ id: target.id, title: cap(target.title, 200) || url, url, front: tabs.length === 0, run: false });
    if (tabs.length >= MAX_TABS) break;
  }
  return tabs;
}

/**
 * The pages a screen shows. The assistant's own hidden browser can hold the main
 * port while the desktop's is closed, or open without remote debugging
 * (browser/manage's `agentBrowsing` and `noRemoteDebugging`): its pages are on no
 * screen, so they are neither listed nor brought forward. Hence the process that
 * LISTENS on the port must be the desktop browser's; one that cannot be told is not.
 */
async function pagesOnScreen(screenId: string, port: number): Promise<ScreenTab[] | null> {
  if (screenId === MAIN_SCREEN_ID) {
    const [desktop, listener] = await Promise.all([findClawboxBrowserPids(await readDesktopBrowserConfig()), portOwnerPid(port)]);
    if (listener === null || !desktop.includes(listener)) return null;
  }
  return pagesOnPort(port);
}

interface RunPage {
  title(): Promise<string>;
  url(): string;
  isClosed(): boolean;
  bringToFront(): Promise<void>;
}

/** The pages of the coding runs' own visible browsers, which have no debugging port: Playwright holds them. */
async function runTabs(): Promise<ScreenTab[]> {
  const open = runWindowPages().filter(({ page }) => !(page as unknown as RunPage).isClosed());
  return Promise.all(open.map(async ({ id, page }) => {
    const p = page as unknown as RunPage;
    // A page that is busy answering a dialog never answers a title: say the address instead.
    const title = await within(p.title().catch(() => ""), "");
    const url = cap(p.url(), 2048);
    return { id: `run:${id}`, title: cap(title, 200) || url, url, front: false, run: true };
  }));
}

/** What the promise says, or `fallback` when it has not said it within RUN_PAGE_TIMEOUT_MS. */
function within<T>(work: Promise<T>, fallback: T): Promise<T> {
  return Promise.race([
    work,
    new Promise<T>((resolve) => setTimeout(() => resolve(fallback), RUN_PAGE_TIMEOUT_MS).unref?.()),
  ]);
}

/** The tabs of the browser on a screen, or null when the id names no screen that is up. */
export async function listTabs(screenId: string): Promise<ScreenTab[] | null> {
  const port = await cdpPortOf(screenId);
  if (port === null) return null;
  const own = (await pagesOnScreen(screenId, port)) ?? [];
  return screenId === MAIN_SCREEN_ID ? [...own, ...(await runTabs())] : own;
}

export type ActivateOutcome = "ok" | "unknown_screen" | "unknown_tab" | "failed";

/**
 * Bring one tab of a screen's browser to the front. The tab must be one the
 * screen lists now, so the request can only name what the list offered: never
 * a DevTools window, an extension page or a target the browser did not list.
 * A run's page is brought forward the way Playwright does it for the run's own
 * tools, and nothing else about its session is touched.
 */
export async function activateTab(screenId: string, tabId: string): Promise<ActivateOutcome> {
  const port = await cdpPortOf(screenId);
  if (port === null) return "unknown_screen";
  if (typeof tabId !== "string" || !TAB_ID_SHAPE.test(tabId)) return "unknown_tab";
  if (tabId.startsWith("run:")) {
    if (screenId !== MAIN_SCREEN_ID) return "unknown_tab";
    const found = runWindowPages().find((p) => `run:${p.id}` === tabId);
    const page = found?.page as unknown as RunPage | undefined;
    if (!page || page.isClosed()) return "unknown_tab";
    try {
      return (await within(page.bringToFront().then(() => true), false)) ? "ok" : "failed";
    } catch {
      return "failed";
    }
  }
  const tab = (await pagesOnScreen(screenId, port))?.find((t) => t.id === tabId);
  if (!tab) return "unknown_tab";
  try {
    const res = await fetch(`http://127.0.0.1:${port}/json/activate/${encodeURIComponent(tab.id)}`, {
      signal: AbortSignal.timeout(CDP_TIMEOUT_MS),
      cache: "no-store",
    });
    return res.ok ? "ok" : "failed";
  } catch {
    return "failed";
  }
}

/**
 * What the picture of a screen needs to connect: its VNC password, or null for
 * a screen without one. Undefined: the id names no screen that is up. Only a
 * caller who passed `refuseUnlessMayWatch` may be handed this.
 */
export async function screenCredentials(screenId: string): Promise<{ password: string | null } | undefined> {
  if (screenId === MAIN_SCREEN_ID) return { password: null };
  if (!SCREEN_ID_SHAPE.test(screenId)) return undefined;
  const screen = findScreen(screenId, { reservedPorts: [await mainCdpPort()] });
  if (!screen || !(await isPortOpen(screen.vncPort, "127.0.0.1", PROBE_TIMEOUT_MS))) return undefined;
  return { password: screenPassword(screen) };
}
