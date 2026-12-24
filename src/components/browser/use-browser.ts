"use client";

import { useCallback, useEffect, useRef, useState } from "react";
import { useT } from "@/lib/i18n";
import { cachedActiveHarness, fetchHarness } from "@/lib/client-harness";
import { browserErrorText, runBrowserAction, type BrowserAction } from "@/lib/browser-actions";
import { autoLaunchSpent, spendAutoLaunch } from "@/lib/browser-auto-launch";
import type { BrowserStatus } from "../BrowserSettingsPanel";

/** How often the status is re-read while nothing is happening, and while
 *  something is: a launch takes up to ~15 s to answer and the bar has to
 *  follow it, but a browser that is simply up does not need that attention. */
const POLL_IDLE_MS = 5000;
const POLL_BUSY_MS = 1500;
/** For how long a launch earns the fast poll. Comfortably past the route's own
 *  ten readiness probes, and short enough that a Chromium which came up but
 *  never bound its port drops back to the idle rate instead of holding it. */
const POLL_BUSY_WINDOW_MS = 45_000;

/** The box's browser: what it is doing, what may be done with it, and the one launch the window makes by itself. */
export function useBrowser(page: "home" | "settings") {
  const { t } = useT();
  const [status, setStatus] = useState<BrowserStatus | null>(null);
  // The latest request must explicitly prove Chromium is absent before the UI
  // offers installation. A null/unreadable response is an availability error,
  // not `installed: false` (and a prior stale payload does not change that).
  const [statusReadable, setStatusReadable] = useState(false);
  // Which agent actually drives this browser. The copy used to say "OpenClaw"
  // on every device — wrong, and confusing, on a Hermes box where the OpenClaw
  // gateway isn't even installed. Defaults to OpenClaw (the native SKU) and is
  // corrected as soon as the device answers.
  const [harnessLabel, setHarnessLabel] = useState(
    () => (cachedActiveHarness() === "hermes" ? "Hermes" : "OpenClaw"),
  );

  useEffect(() => {
    let alive = true;
    void fetchHarness().then((d) => {
      if (alive && d) setHarnessLabel(d.active === "hermes" ? "Hermes" : "OpenClaw");
    });
    return () => { alive = false; };
  }, []);
  const [loading, setLoading] = useState(true);
  const [actionLoading, setActionLoading] = useState<BrowserAction | null>(null);
  /** Why the last thing asked for was refused, in the owner's words. A read that failed is `statusReadable`. */
  const [error, setError] = useState<string | null>(null);
  const lastStatusJson = useRef("");

  const fetchStatus = useCallback(async () => {
    try {
      const res = await fetch("/setup-api/browser/manage");
      if (!res.ok) throw new Error("Failed to fetch status");
      const data = await res.json() as BrowserStatus | null;
      if (!data?.chromium || typeof data.chromium.installed !== "boolean") {
        throw new Error("Failed to fetch status");
      }
      // Only update state if data actually changed to avoid unnecessary re-renders
      const json = JSON.stringify(data);
      if (json !== lastStatusJson.current) {
        lastStatusJson.current = json;
        setStatus(data);
      }
      setStatusReadable(true);
    } catch {
      setStatusReadable(false);
    } finally {
      setLoading(false);
    }
  }, []);

  const browserRunning = status?.browser?.running ?? false;
  const cdpReady = status?.browser?.cdpReady ?? false;
  // The owner's own browser, open on its profile but never given the CDP
  // port: running, and never going to answer — not "starting".
  const noRemoteDebugging = browserRunning && (status?.browser?.noRemoteDebugging ?? false);
  // A browser the owner started themselves: ClawBox does not close it, so the
  // header offers Open (which brings it forward) rather than Close.
  // Nor the box's one browser, which the assistant shares and the keeper
  // keeps running (src/lib/shared-browser.ts).
  const closable = browserRunning && !(status?.browser?.external ?? false) && !(status?.browser?.shared ?? false);
  // A launch is in flight, or a process exists that has not bound its port
  // yet. Both are "something is happening, wait", and both want the faster
  // poll and the word over the screen.
  const starting = actionLoading === "open-browser" || (browserRunning && !cdpReady && !noRemoteDebugging);

  // One read on mount. Its own effect so that a change of cadence below does
  // not fire a second one milliseconds after the first.
  useEffect(() => { void (async () => { await fetchStatus(); })(); }, [fetchStatus]);

  // The fast poll FOLLOWS a launch; it must never become the standing rate.
  // `starting` also covers "a process exists that has not bound its port", and
  // a Chromium that never binds one would otherwise keep this window reading
  // the manage route every 1.5 s for as long as it is open — a route that runs
  // `chromium --version` and walks the process table on every read.
  useEffect(() => {
    if (!starting) {
      const id = setInterval(() => { void fetchStatus(); }, POLL_IDLE_MS);
      return () => clearInterval(id);
    }
    let id = setInterval(() => { void fetchStatus(); }, POLL_BUSY_MS);
    const calm = setTimeout(() => {
      clearInterval(id);
      id = setInterval(() => { void fetchStatus(); }, POLL_IDLE_MS);
    }, POLL_BUSY_WINDOW_MS);
    return () => { clearTimeout(calm); clearInterval(id); };
  }, [fetchStatus, starting]);

  // Clear actionLoading once polling sees the requested end-state. Some
  // actions (enable/disable restart the gateway) can outlast or hang the
  // POST request — without this, the button stays stuck on "Enabling..."
  // even though the backend already reflects the new state.
  const settled = !!status && (
    (actionLoading === "enable" && status.enabled) ||
    (actionLoading === "disable" && !status.enabled) ||
    (actionLoading === "open-browser" && status.browser?.running) ||
    (actionLoading === "close-browser" && !status.browser?.running)
  );
  if (settled) setActionLoading(null);

  const doAction = useCallback(async (action: BrowserAction) => {
    // The owner's own hand on the browser, whichever way it went: the window
    // has nothing left to decide after it, and must not re-open on the next
    // remount what was just closed on purpose.
    if (action === "open-browser" || action === "close-browser") spendAutoLaunch();
    setActionLoading(action);
    setError(null);
    const result = await runBrowserAction(action);
    if (!result.ok) setError(browserErrorText(t, result));
    await fetchStatus();
    setActionLoading(null);
  }, [fetchStatus, t]);

  const chromiumInstalled = status?.chromium?.installed ?? false;
  const agentBrowsing = !browserRunning && (status?.browser?.agentBrowsing ?? false);
  const isEnabled = status?.enabled ?? false;
  // The window needs the link on the switch editions — that is what writes the
  // agent's tools profile — and a binary a system service can start. Chromium
  // being merely "installed" is not that: the snap build is refused by
  // scripts/launch-browser.sh, which is why the route answers `serviceSafe`.
  const canRunBrowser = isEnabled && chromiumInstalled && status?.chromium?.serviceSafe !== false;

  const face: "wizard" | "settings" | "home" =
    page === "settings" ? "settings"
      : status?.setupComplete === false ? "wizard"
        : "home";

  // Kept outside React on purpose (see browser-auto-launch.ts): the fact has
  // to outlive the mount, and "we have already tried" has to be true before
  // the request comes back — the poll would otherwise fire a second launch
  // while the first is still inside the route's ten-second wait for CDP.
  useEffect(() => {
    if (autoLaunchSpent() || face !== "home" || !status) return;
    // The switch is the owner's, and the setup route refuses the MCP bearer,
    // so `ui_open_app("browser")` cannot turn it back on to get itself a
    // window the owner said no to.
    if (status.autoOpen === false) return;
    if (status.browser?.running) { spendAutoLaunch(); return; }
    // Not while the agent is mid-task in its own headless browser: opening
    // ours terminates that one. The card over the screen offers the same
    // action by hand, which is a person asking rather than a window deciding.
    if (status.browser?.agentBrowsing) return;
    if (!canRunBrowser) return;
    spendAutoLaunch();
    void (async () => { await doAction("open-browser"); })();
  }, [status, face, canRunBrowser, doAction]);

  return {
    status, statusReadable, harnessLabel, loading, actionLoading, error, face, fetchStatus, doAction,
    browserRunning, noRemoteDebugging, closable, starting, agentBrowsing, chromiumInstalled, canRunBrowser,
  };
}

export type BrowserLink = ReturnType<typeof useBrowser>;
