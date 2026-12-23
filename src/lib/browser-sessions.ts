/**
 * The CDP page handles /setup-api/browser hands out, and who opened each one.
 *
 * It lived inside the route as a bare Map. That was enough while every caller
 * was the assistant driving the desktop's own Chromium, and wrong as soon as a
 * delegated coding run started driving it too:
 *
 *   - the route reused `context.pages().at(-1)`, so a run steered the tab the
 *     owner was reading, and the ten-minute idle sweep then CLOSED that tab;
 *   - nothing recorded which run a page belonged to, so a run that never
 *     called browser_close left its page on the last file:// it rendered until
 *     the sweep got to it — and the sweep could not tell whose page it was.
 *
 * So a session now carries the run that opened it (null for the assistant or
 * the owner), the runner closes exactly its own pages when a run settles
 * (`closeSessionsForRun`), and the route opens a NEW page for a run instead of
 * borrowing the last one. SERVER ONLY: it holds live Playwright handles.
 *
 * In memory on purpose, like the page handles themselves: a web-server restart
 * takes the CDP connection with it, so there is nothing for a persisted record
 * to refer to.
 *
 * A coding run that launches with its own `codingRunId` gets a browser PROCESS
 * of its own too (see "A run's own browser" below), kept beside its sessions so
 * that the same call that closes the pages ends the process.
 */
import fs from "fs";
import os from "os";
import path from "./runtime-path";

/** The little of a Playwright Page this module needs — see the route for the rest. */
export interface SessionPage {
  close(): Promise<void>;
}

/**
 * Which Chromium a page lives in: the desktop window the owner can watch, or
 * the headless one the web server launches for itself.
 *
 * It belongs to the SESSION rather than to the device, because the owner's
 * switch (CODING_AGENT_REAL_BROWSER_CONFIG_KEY) is read per session and the
 * answer can differ from what was asked for — a foreign Chromium on the CDP
 * port, or a desktop launch that failed, both land a run in the headless one.
 * A run that asked for the screen has no other way to find that out, so every
 * answer the route sends names the browser that served it.
 */
export type BrowserKind = "desktop" | "headless";

export interface BrowserSession<P extends SessionPage = SessionPage> {
  page: P;
  lastActivity: number;
  /** The coding run that opened this page, or null for the owner/assistant. */
  runId: string | null;
  /**
   * The `codingRunId` the launch itself carried, or null when it carried none.
   *
   * Not the same as `runId`: a launch without one while a run is live is
   * TAGGED with that run (activeRunId), so its pages close when the run
   * settles — but it was opened by the assistant, the owner or the desktop,
   * not by the run's own tools. A request that names a run may only drive a
   * page launched under that name; anything else would let a run capture, and
   * report as its own work, a tab it never opened.
   */
  codingRunId: string | null;
  /** The browser this page is actually in — see BrowserKind. */
  browser: BrowserKind;
  /** The page lives in the run's own browser process, not in a browser shared with anybody. */
  inRunBrowser: boolean;
}

const sessions = new Map<string, BrowserSession>();
let sessionCounter = 0;

/**
 * Close the page (not the shared Browser) after ten minutes of inactivity, so
 * a stale cleanup does not tear the CDP connection out from under the next
 * tool call.
 */
export const SESSION_TIMEOUT_MS = 10 * 60 * 1000;

/** Register a page and answer the id every later action names it by. */
// `browser` is required, with no default: the one answer worth refusing to
// guess at is this one. A caller that forgot would claim the owner's screen
// for a page nobody can see, which is the lie this field exists to prevent.
// `codingRunId` may default: null fails closed — no run's request can use it.
export function openSession<P extends SessionPage>(
  page: P,
  runId: string | null,
  browser: BrowserKind,
  codingRunId: string | null = null,
  inRunBrowser = false,
): string {
  const id = `browser-${++sessionCounter}`;
  sessions.set(id, { page, lastActivity: Date.now(), runId, codingRunId, browser, inRunBrowser });
  return id;
}

/** Forget a session WITHOUT closing its page — for a page that is already gone. */
export function dropSession(id: string): void {
  const session = sessions.get(id);
  sessions.delete(id);
  // Its tab is already gone: a run's browser with no page left goes too.
  if (session?.inRunBrowser && session.runId) void closeRunBrowserIfIdle(session.runId);
}

/** The live session for an id, or null. Does NOT stamp the activity clock. */
export function getSession<P extends SessionPage = SessionPage>(id: string): BrowserSession<P> | null {
  return (sessions.get(id) as BrowserSession<P> | undefined) ?? null;
}

/** Note that this session did something, so the idle sweep leaves it alone. */
export function touchSession(id: string): void {
  const session = sessions.get(id);
  if (session) session.lastActivity = Date.now();
}

/** Close one session's page and forget it. Answers whether there was one. */
export async function closeSession(id: string): Promise<boolean> {
  const session = sessions.get(id);
  if (!session) return false;
  sessions.delete(id);
  await session.page.close().catch(() => {});
  if (session.inRunBrowser && session.runId) await closeRunBrowserIfIdle(session.runId);
  return true;
}

/**
 * Close every page a run opened, and answer how many.
 *
 * Called when a run settles or is stopped. It can close nothing at all — a run
 * that used browser_close itself, or never opened a page — and that is the
 * normal case rather than a failure.
 */
export async function closeSessionsForRun(runId: string): Promise<number> {
  const mine = [...sessions.entries()].filter(([, session]) => session.runId === runId);
  for (const [id] of mine) sessions.delete(id);
  // The run's own browser goes with it — also one still being launched. Taken
  // before anything is awaited: a run resumed meanwhile may have a new one.
  const browserClosed = closeRunBrowser(runId);
  await Promise.all(mine.map(([, session]) => session.page.close().catch(() => {})));
  await browserClosed;
  return mine.length;
}

/** Close the sessions nobody has touched in SESSION_TIMEOUT_MS; answers their ids. */
export function sweepIdle(now = Date.now()): string[] {
  const stale: string[] = [];
  for (const [id, session] of sessions) {
    if (now - session.lastActivity <= SESSION_TIMEOUT_MS) continue;
    stale.push(id);
    sessions.delete(id);
    void session.page.close().catch(() => {}).then(() => {
      if (session.inRunBrowser && session.runId) return closeRunBrowserIfIdle(session.runId);
    });
  }
  return stale;
}

/**
 * The pages open in a coding run's OWN VISIBLE browser, each with the run that
 * owns it — what the Browser app lists beside the owner's tabs (TASK-3885). A
 * run's headless browser has no window to bring forward, and the shared
 * browser's pages are the owner's. Read only: nothing here stamps the idle
 * clock, so looking at a run's tab never keeps its session alive.
 */
export function runWindowPages(): Array<{ id: string; runId: string; page: SessionPage }> {
  const pages: Array<{ id: string; runId: string; page: SessionPage }> = [];
  for (const [id, session] of sessions) {
    if (session.inRunBrowser && session.browser === "desktop" && session.runId) {
      pages.push({ id, runId: session.runId, page: session.page });
    }
  }
  return pages;
}

/**
 * How many pages are open, all of them or only those in one browser. The
 * headless Chromium of our own is closed when ITS count reaches zero — a page
 * on the desktop browser says nothing about whether ours is still needed, and
 * both can be in use at once when the owner's switch moves between sessions.
 */
export function sessionCount(browser?: BrowserKind): number {
  if (!browser) return sessions.size;
  let n = 0;
  // A run's own browser is closed with the run: it never keeps the shared one up.
  for (const session of sessions.values()) if (session.browser === browser && !session.inRunBrowser) n += 1;
  return n;
}

// ---- A run's own browser ------------------------------------------------
//
// Until now every run, the assistant and the owner shared ONE browser: its
// cookies, its storage, its window and its focus. A launch that names its
// `codingRunId` now gets a browser process of that run only, on an empty
// temporary profile, and it ends with the run (settled, stopped, paused), with
// its last page, or with the web server. Anything over the memory cap — or
// that cannot start — is answered with the shared browser, as before.

/** The browser process a run owns. The route adds what it needs to drive it. */
export interface RunBrowser {
  kind: BrowserKind;
  /** The run's own pages open in it right now; a tab a site opened by itself is not one. */
  pageCount(): number;
  /** Close the process and remove its profile folder. Safe to call twice. */
  close(): Promise<void>;
}

/** The run ended while its browser was still starting; nothing was left running. */
export class RunEndedError extends Error {
  constructor() {
    super("Coding run is not active");
    this.name = "RunEndedError";
  }
}

const runBrowsers = new Map<string, RunBrowser>();
const runLaunches = new Map<string, { promise: Promise<RunBrowser | null>; ended: boolean }>();
/** Browsers and launches no run has any more whose process may still be there: each keeps its place under the cap. */
const retiring = new Set<object>();

/**
 * How many run browsers may be open at once, from the box's memory: one per
 * 5 GiB, at most six. An 8 GB board (7.4 GiB seen) gets 1, 16 GB gets 3, 32 GB
 * and up get 6, and under 5 GiB none (every run keeps the shared browser).
 */
export function runBrowserCap(totalBytes = os.totalmem()): number {
  return Math.max(0, Math.min(6, Math.floor(totalBytes / 2 ** 30 / 5)));
}

/**
 * The run's browser: the one it has, the one it is already starting (two first
 * launches of a run share one process), or a new one from `start`. Answers null
 * when the run must use the shared browser instead — over the cap, or `start`
 * failed. Throws RunEndedError when the run ended while it was starting.
 */
export async function acquireRunBrowser<B extends RunBrowser>(
  runId: string,
  start: () => Promise<B>,
  cap = runBrowserCap(),
): Promise<B | null> {
  const held = runBrowsers.get(runId);
  if (held) return held as B;
  const pending = runLaunches.get(runId);
  if (pending) return pending.promise as Promise<B | null>;
  if (runBrowsers.size + runLaunches.size + retiring.size >= cap) {
    console.log(`[Browser] run browser: over the cap of ${cap}; the run uses the shared browser`);
    return null;
  }
  const launch = { ended: false, promise: null as unknown as Promise<RunBrowser | null> };
  runLaunches.set(runId, launch);
  launch.promise = (async () => {
    try {
      const browser = await start();
      if (launch.ended) {
        await browser.close().catch(() => {});
        throw new RunEndedError();
      }
      runBrowsers.set(runId, browser);
      return browser;
    } catch (err) {
      if (err instanceof RunEndedError) throw err;
      // The run ended while it was starting: the caller must not fall back to
      // the shared browser for a run that no longer exists.
      if (launch.ended) throw new RunEndedError();
      console.warn("[Browser] run browser did not start; the run uses the shared browser:", err instanceof Error ? err.message : err);
      return null;
    } finally {
      if (runLaunches.get(runId) === launch) runLaunches.delete(runId);
      retiring.delete(launch);
    }
  })();
  return launch.promise as Promise<B | null>;
}

/** Forget a run browser that has already exited by itself (not a close). */
export function forgetRunBrowser(runId: string, browser: RunBrowser): void {
  if (runBrowsers.get(runId) === browser) runBrowsers.delete(runId);
}

/** Close a run's browser, and mark one still starting so it closes the moment it is up. */
export async function closeRunBrowser(runId: string): Promise<void> {
  const launching = runLaunches.get(runId);
  if (launching) {
    launching.ended = true;
    // Not the next launch's to join: a resumed run starts its own.
    runLaunches.delete(runId);
    retiring.add(launching);
  }
  const browser = runBrowsers.get(runId);
  if (!browser) return;
  runBrowsers.delete(runId);
  retiring.add(browser);
  await browser.close().catch(() => {});
  retiring.delete(browser);
}

/** Close the run's browser once none of the run's pages is left in it. */
export async function closeRunBrowserIfIdle(runId: string): Promise<void> {
  const browser = runBrowsers.get(runId);
  if (browser && browser.pageCount() === 0) await closeRunBrowser(runId);
}

const PROFILE_PREFIX = "clawbox-run-browser-";
// On globalThis: a reloaded module (dev) must not stack another exit handler.
const global = globalThis as { __clawboxRunBrowserProfiles?: Set<string> };
const exitHookInstalled = global.__clawboxRunBrowserProfiles !== undefined;
const liveProfiles = (global.__clawboxRunBrowserProfiles ??= new Set<string>());

/**
 * A new empty profile folder for a run's browser. The server's pid is in the
 * name so the next start can tell a folder a crashed server left behind.
 */
export async function makeRunBrowserProfileDir(): Promise<string> {
  const dir = await fs.promises.mkdtemp(path.join(os.tmpdir(), `${PROFILE_PREFIX}${process.pid}-`));
  liveProfiles.add(dir);
  return dir;
}

/** Remove a profile folder made by makeRunBrowserProfileDir. */
export async function removeRunBrowserProfileDir(dir: string): Promise<void> {
  try {
    await fs.promises.rm(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
    liveProfiles.delete(dir);
  } catch (err) {
    // Still listed, so the server's exit tries again.
    console.warn("[Browser] a run browser's profile folder could not be removed yet:", err instanceof Error ? err.message : err);
  }
}

/** Profile folders of server processes that no longer exist (a crash, a SIGKILL). */
export function sweepStaleRunBrowserProfiles(): number {
  let removed = 0;
  let names: string[];
  try {
    names = fs.readdirSync(os.tmpdir());
  } catch {
    return 0;
  }
  for (const name of names) {
    const match = new RegExp(`^${PROFILE_PREFIX}(\\d+)-`).exec(name);
    if (!match) continue;
    const pid = Number(match[1]);
    try {
      process.kill(pid, 0);
      continue; // alive: not ours to remove
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code !== "ESRCH") continue;
    }
    try {
      fs.rmSync(path.join(os.tmpdir(), name), { recursive: true, force: true });
      removed += 1;
    } catch { /* left for the next start */ }
  }
  return removed;
}

// A run browser exits with the server (its pipe closes), but its profile folder
// does not: remove the ones this server made on a normal exit, and the ones a
// crashed server left on the next start.
if (!exitHookInstalled) {
  process.on("exit", () => {
    for (const dir of liveProfiles) {
      try { fs.rmSync(dir, { recursive: true, force: true }); } catch { /* swept on the next start */ }
    }
  });
}
sweepStaleRunBrowserProfiles();

/** Test hook: forget every session without touching the (mocked) pages. */
export function _resetBrowserSessionsForTests(): void {
  sessions.clear();
  sessionCounter = 0;
  runBrowsers.clear();
  runLaunches.clear();
  retiring.clear();
}
