export const dynamic = "force-dynamic";

import { NextResponse } from "next/server";
import { execFile } from "child_process";
import { promisify } from "util";
import { constants as fsConstants } from "fs";
import fs from "fs/promises";
import path from "@/lib/runtime-path";
import type { OpenClawConfig } from "@/lib/openclaw-config";
import { openclawIsAbsent, readConfig, restartGateway, runOpenclawConfigSet } from "@/lib/openclaw-config";
import { CONFIG_ROOT } from "@/lib/config-store";
import { sqliteGet, sqliteSet } from "@/lib/sqlite-store";
import {
  findBrowserPidsStartedByUnit,
  findCdpPortHolders,
  findClawboxBrowserPids,
  inspectClawboxBrowser,
  isStartedByBrowserUnit,
  terminateClawboxBrowser,
  terminateForeignCdpBrowser,
} from "@/lib/process-match";
import { findPlaywrightChromium } from "@/lib/cdp-probe";
import { focusRunningBrowser } from "@/lib/browser-clean-start";
import { BROWSER_UNIT, cdpEndpoint, normalizeCdpPort, readDesktopBrowserConfig, type DesktopBrowserConfig } from "@/lib/desktop-browser-config";
import { hasOwnerSession } from "@/lib/owner-session";
import { findGoogleChrome, googleChromeArchSupported, isSnapBuild } from "@/lib/browser-choices";
import { startRootStep } from "@/lib/root-step-runner";
import { readRootStepJournalTail } from "@/lib/root-step-journal";
import { cleanBrowserLocks } from "@/lib/shared-browser-runtime";
import { PROFILE_MIGRATION_KEY, type ProfileMigrationRecord } from "@/lib/shared-browser";
import { get as configGet } from "@/lib/config-store";
import {
  getBrowserAutoOpen,
  getBrowserSetupComplete,
  getBrowserStartUrl,
  writeBrowserLaunchEnv,
} from "@/lib/browser-setup";
import { isSameOriginRequest } from "@/lib/same-origin";

const exec = promisify(execFile);
const CLAWBOX_USER = process.env.SUDO_USER || process.env.USER || "clawbox";
const HOME = CLAWBOX_USER === "root" ? "/home/clawbox" : `/home/${CLAWBOX_USER}`;
const PLAYWRIGHT_BROWSERS_DIR = path.join(HOME, ".cache", "ms-playwright");
// The profile, CDP port and executable are the owner's to choose
// (src/lib/desktop-browser-config.ts) and are read per request, so an edit to
// the launch env file reaches this route and the launch script together.
const BROWSER_ENABLED_KEY = "browser:integration-enabled";

/**
 * Is the browser↔agent link a switch the owner flips, or is it simply always on?
 *
 * On OpenClaw it is a switch. "Enable" writes `tools.profile: full` and
 * `tools.web.search.enabled: true` into ~/.openclaw/openclaw.json and bounces
 * the gateway, because the agent ships with a restricted `coding` tool profile
 * that has no browsing in it.
 *
 * On Hermes there is no switch, because there is nothing to switch. The four
 * ClawBox browser tools (browser_open / browser_navigate / browser_screenshot /
 * browser_close in mcp/tools/browser.ts) are registered on this edition
 * unconditionally, scripts/register-mcp.sh wires the ClawBox MCP server into
 * ~/.hermes/config.yaml at every web-server boot, and that same script turns the
 * harness's own browser toolset off so browsing goes through those tools and
 * therefore through the Chromium window on the desktop. Hermes has no
 * `tools.profile` to flip and no separate web-search tool to arm.
 *
 * So the panel previously offered an Activate button here that could only ever
 * fail: the action reached for the `openclaw` CLI, which this edition does not
 * ship, and the owner got "The OpenClaw CLI is not available on this edition."
 * for a capability that was already working. `alwaysOn` is how the route tells
 * the client which of the two worlds it is in, so the panel can state the truth
 * instead of offering a switch.
 *
 * Keyed on the EDITION, not the active harness: a `dual` box still has the
 * OpenClaw CLI and its gateway, so it keeps the switch exactly as before.
 */
function integrationIsAlwaysOn(): boolean {
  return openclawIsAbsent();
}

// ─── Helpers ─────────────────────────────────────────────────────────────────

async function installPlaywrightChromium(): Promise<void> {
  // The checkout, not the cwd. In production the cwd is `.next/standalone`
  // (Next's standalone server.js chdirs there) and scripts/postbuild.sh copies
  // only the `playwright` and `playwright-core` PACKAGES into that tree — it
  // creates no `node_modules/.bin` — so this path was a guaranteed ENOENT on
  // every box. The caller swallows that into a console.warn and still answers
  // `{ ok: true }` off whatever apt/snap Chromium is around, which on Ubuntu
  // 24.04 is the snap wrapper `isServiceSafeChromium()` refuses: the one
  // browser that would have worked could never be installed. Measured
  // read-only on the OpenClaw box 2026-09-05 — present and executable in the
  // checkout, absent under `.next/standalone`.
  const playwrightBin = path.join(CONFIG_ROOT, "node_modules", ".bin", "playwright");
  await fs.access(playwrightBin, fsConstants.X_OK);
  await exec(playwrightBin, ["install", "chromium"], {
    timeout: 300000,
    env: {
      ...process.env,
      HOME,
      PLAYWRIGHT_BROWSERS_PATH: PLAYWRIGHT_BROWSERS_DIR,
    },
  });
}

interface ChromiumInfo {
  installed: boolean;
  path?: string;
  version?: string;
  /**
   * Whether clawbox-browser.service could actually start this binary — see
   * isServiceSafeChromium(). Absent when nothing is installed.
   */
  serviceSafe?: boolean;
  /** The owner named this browser (CLAWBOX_BROWSER_EXECUTABLE) rather than ClawBox finding one. */
  configured?: boolean;
}

/**
 * Can a SYSTEM SERVICE start this binary?
 *
 * scripts/launch-browser.sh refuses the snap wrapper, because snap's cgroup
 * confinement makes Chromium fail under systemd. So a device can report
 * Chromium as installed and still have clawbox-browser.service exit 1 the
 * moment the owner presses Open — which the panel used to discover as a 500
 * ten seconds later. This asks the script's own question before anything is
 * started.
 */
async function isServiceSafeChromium(bin: string): Promise<boolean> {
  // Settings → Browser's own answer (a link to the snap is the snap too), so
  // what the picker offers and what Open starts never disagree.
  return !(await isSnapBuild(bin));
}

/** One found binary, with its version if it will say and whether a service
 *  could start it. */
async function describeChromium(binPath: string, serviceSafe?: boolean): Promise<ChromiumInfo> {
  const safe = serviceSafe ?? await isServiceSafeChromium(binPath);
  try {
    const { stdout: ver } = await exec(binPath, ["--version"], { timeout: 5000 });
    return { installed: true, path: binPath, version: ver.trim(), serviceSafe: safe };
  } catch {
    return { installed: true, path: binPath, serviceSafe: safe };
  }
}

async function checkChromium(config: Pick<DesktopBrowserConfig, "executable">): Promise<ChromiumInfo> {
  // The owner named their own browser: that one, or nothing. Reporting some
  // other Chromium as installed would promise a window the launch script
  // refuses to open — it never starts a different build on the owner's
  // profile, which could migrate it or lose its sign-ins.
  if (config.executable) {
    try {
      const info = await fs.stat(config.executable);
      if (!info.isFile()) throw new Error("not a file");
      await fs.access(config.executable, fsConstants.X_OK);
    } catch {
      return { installed: false, path: config.executable, configured: true };
    }
    return { ...(await describeChromium(config.executable)), configured: true };
  }

  // Full chrome only: this is the browser the owner will see in a window,
  // and a headless shell cannot open one.
  const playwrightChromium = findPlaywrightChromium(PLAYWRIGHT_BROWSERS_DIR, { preferHeadless: false });
  // The Playwright runtime is the build install.sh puts there precisely
  // because a service can start it, so it needs no snap test.
  if (playwrightChromium) return describeChromium(playwrightChromium, true);

  // Check known paths directly first (fast, no subprocess), then fall back to
  // `which`. Past a snap build to one a service can start, as the launch
  // script goes; the snap is the answer only when it is all there is.
  let snapOnly: string | null = null;
  const knownPaths = ["/usr/bin/chromium-browser", "/snap/bin/chromium", "/usr/bin/chromium", "/usr/bin/google-chrome-stable", "/usr/bin/google-chrome"];
  for (const p of knownPaths) {
    try {
      await fs.access(p, fsConstants.X_OK);
    } catch {
      continue;
    }
    if (await isServiceSafeChromium(p)) return describeChromium(p, true);
    snapOnly ??= p;
  }
  // Fallback: use `which` for non-standard installs
  const candidates = ["chromium-browser", "chromium", "google-chrome"];
  for (const bin of candidates) {
    try {
      const { stdout } = await exec("which", [bin], { timeout: 3000 });
      const found = stdout.trim();
      if (!found) continue;
      if (await isServiceSafeChromium(found)) return describeChromium(found, true);
      snapOnly ??= found;
    } catch {}
  }
  return snapOnly ? describeChromium(snapOnly, false) : { installed: false };
}

interface BrowserState {
  running: boolean;
  pid?: number;
  cdpReady: boolean;
  /** The assistant's background browser holds the CDP port (TASK-515). */
  agentBrowsing?: boolean;
  /** Somebody else's browser — not the assistant's — holds the CDP port. */
  portTaken?: boolean;
  /**
   * The configured browser is open on the owner's profile, but ClawBox did not
   * start it — the owner did. Close leaves it alone, so the app offers none.
   */
  external?: boolean;
  /**
   * The owner's browser is open on its profile without answering on the
   * configured port — started without remote debugging, or on another port.
   * No amount of waiting makes it answer, so it is not "starting".
   */
  noRemoteDebugging?: boolean;
  /**
   * This is the box's ONE browser, shared with the assistant and kept running
   * (src/lib/shared-browser.ts). Close would take the assistant's browser away
   * with the owner's window, so the app offers none and the route refuses it.
   * Absent only on a box whose owner chose the isolated assistant browser.
   */
  shared?: boolean;
}

/** Check if browser is running and CDP is accessible */
async function getBrowserStatus(config: DesktopBrowserConfig): Promise<BrowserState> {
  // Identify the browser by its executable + the configured profile dir, never
  // by a regex over whole command lines — see src/lib/process-match.ts. The
  // harness runs each chat turn as `hermes chat -q <user's message>`, so a
  // command-line pattern is matchable from a chat message.
  let cdpReady = false;
  try {
    const res = await fetch(`${cdpEndpoint(config)}/json/version`, { signal: AbortSignal.timeout(2000) });
    cdpReady = res.ok;
  } catch {}

  // "Running" means the configured desktop browser process exists — the one
  // on the configured profile, whoever started it. The CDP port answering is
  // NOT that proof: the agent's own headless browser binds the same port
  // whenever it browses before the owner opens the desktop browser, and
  // reporting that as a running desktop browser (green tick, PID, Close
  // button) was TASK-515. findClawboxBrowserPids handles its own I/O failures
  // and returns [].
  const found = await inspectClawboxBrowser(config);
  if (found.pids.length > 0) {
    const state: BrowserState = { running: true, pid: found.pids[0], cdpReady };
    // On ClawBox's own profile every browser is ClawBox's, as before. On the
    // owner's, who started it decides what Close may do, and a browser that
    // was never given the port is not "starting" — it never will answer.
    if (!config.ownProfile) {
      if (found.startedByUnit.length === 0) state.external = true;
      // Never given the port, so whatever answers there is SOME OTHER
      // browser: not this one's readiness, and not one for Open to focus.
      // Started on a port of its own choosing (=0), it serves the configured
      // one when its DevToolsActivePort names that port and the port answers.
      const choseThisPort = found.dynamicPort && cdpReady && normalizeCdpPort(
        (await fs.readFile(path.join(config.profileDir, "DevToolsActivePort"), "utf-8").catch(() => "")).split("\n")[0],
      ) === config.cdpPort;
      if (!found.servingPort && !choseThisPort) {
        state.cdpReady = false;
        state.noRemoteDebugging = true;
      }
    }
    return state;
  }
  if (cdpReady) {
    // Something else answers the port. Only a browser identified as a
    // PERSON's makes it "taken"; anything else is the agent's, as before —
    // including a holder /proc cannot show us.
    const holders = await findCdpPortHolders(config);
    if (holders.other.length > 0 && holders.assistant.length === 0) {
      return { running: false, cdpReady: true, portTaken: true };
    }
    return { running: false, cdpReady: true, agentBrowsing: true };
  }
  return { running: false, cdpReady: false };
}

const readOpenClawConfig = readConfig;

async function getPersistedBrowserEnabled(): Promise<boolean | null> {
  try {
    const stored = await sqliteGet(BROWSER_ENABLED_KEY);
    if (stored === "true") return true;
    if (stored === "false") return false;
    return null;
  } catch (err) {
    console.warn("[browser] Failed to read persisted browser state:", err);
    return null;
  }
}

async function persistBrowserEnabled(enabled: boolean): Promise<void> {
  await sqliteSet(BROWSER_ENABLED_KEY, enabled ? "true" : "false");
}

// ─── GET — status ────────────────────────────────────────────────────────────

export async function GET() {
  try {
    const alwaysOn = integrationIsAlwaysOn();

    // On an always-on edition neither of the last two reads means anything:
    // there is no ~/.openclaw/openclaw.json to hold a tools profile, and the
    // sqlite flag only ever recorded the OpenClaw switch. Skip them rather than
    // derive a "disabled" answer from files this edition does not keep.
    const desktop = await readDesktopBrowserConfig();
    const [chromium, browser, config, persistedEnabled, autoOpen, startUrl] = await Promise.all([
      checkChromium(desktop),
      getBrowserStatus(desktop),
      alwaysOn ? Promise.resolve({} as OpenClawConfig) : readOpenClawConfig(),
      alwaysOn ? Promise.resolve(null) : getPersistedBrowserEnabled(),
      getBrowserAutoOpen(),
      getBrowserStartUrl(),
    ]);

    const enabled = alwaysOn || (persistedEnabled ?? (config.tools?.profile === "full"));
    if (!desktop.agentIsolated) browser.shared = true;
    // What the one-time profile migration found, for the panel's notice: only
    // the outcome that left sign-ins behind is worth a sentence.
    const migration = (await configGet(PROFILE_MIGRATION_KEY).catch(() => null)) as ProfileMigrationRecord | null;
    const legacyAgentProfile = !desktop.agentIsolated && migration?.outcome === "kept-separate"
      ? migration.agentProfiles?.[0] ?? null
      : null;

    return NextResponse.json({
      chromium,
      browser,
      enabled,
      alwaysOn,
      cdpPort: desktop.cdpPort,
      // Which profile "the browser" is, and whether it is ClawBox's own or
      // one of the owner's (src/lib/desktop-browser-config.ts).
      profileDir: desktop.profileDir,
      ownProfile: desktop.ownProfile,
      // One browser for the owner and the assistant (the default), or the
      // assistant on a hidden browser of its own (the escape hatch).
      sharedWithAssistant: !desktop.agentIsolated,
      // Set when this box had a separate assistant profile whose sign-ins did
      // not come along: where that profile is kept.
      legacyAgentProfile,
      // The wizard's flag, and the two settings the app reads on the same
      // poll it already runs — one answer, so the face it shows and the state
      // it shows can never come from two different moments.
      setupComplete: await getBrowserSetupComplete(enabled && chromium.installed),
      autoOpen,
      startUrl,
    });
  } catch (err) {
    return NextResponse.json({ error: err instanceof Error ? err.message : "Status check failed" }, { status: 500 });
  }
}

// ─── POST — actions ──────────────────────────────────────────────────────────

export async function POST(req: Request) {
  if (!isSameOriginRequest(req)) {
    return NextResponse.json({ error: "This can only be done from this ClawBox's own pages.", code: "cross_origin" }, { status: 403 });
  }
  try {
    const { action } = await req.json();

    switch (action) {
      case "install-chromium": {
        let installError: Error | null = null;
        try {
          // Recover from any interrupted dpkg state before apt. Non-fatal:
          // if recovery itself fails, the subsequent apt-get call will surface
          // the real error — log so the failure is diagnosable.
          await exec("/usr/bin/sudo", ["dpkg", "--configure", "-a"], { timeout: 60000 }).catch((err) => {
            console.warn("[browser/install-chromium] dpkg --configure -a recovery failed (continuing):", err instanceof Error ? err.message : err);
          });
          await exec("/usr/bin/sudo", ["apt-get", "update", "-qq"], { timeout: 30000 });
          await exec("/usr/bin/sudo", ["apt-get", "install", "-y", "-qq", "chromium-browser"], { timeout: 120000 });
        } catch {
          try {
            await exec("/usr/bin/sudo", ["snap", "install", "chromium"], { timeout: 120000 });
          } catch (snapErr) {
            try {
              await exec("/usr/bin/sudo", ["apt-get", "install", "-y", "-qq", "chromium"], { timeout: 120000 });
            } catch {
              installError = new Error(`Failed to install Chromium: ${snapErr instanceof Error ? snapErr.message : "unknown error"}`);
            }
          }
        }

        try {
          await installPlaywrightChromium();
        } catch (err) {
          if (installError) throw installError;
          console.warn("[browser] Playwright Chromium install failed:", err);
        }

        // What the install itself produced — ClawBox's own Chromium, never
        // the owner's configured browser, which this action does not install.
        const chromium = await checkChromium({ executable: null });
        if (!chromium.installed) {
          throw installError ?? new Error("Chromium install finished but no browser binary was detected");
        }

        return NextResponse.json({ ok: true, chromium });
      }

      case "install-chrome": {
        // Settings → Browser → Install Google Chrome: install.sh's (and
        // install-x64.sh's) own `google_chrome_install` step, started as root
        // through the one launcher the web server is granted (the step is on
        // WEB_ROOT_STEPS), waited for like install/run-step waits. OWNER ONLY:
        // a root install from Google's repository is the person's decision,
        // and the agent's bearer also reaches this route.
        if (!(await hasOwnerSession(req))) {
          return NextResponse.json({ error: "Installing Google Chrome needs the owner's signed-in browser session.", code: "owner_only" }, { status: 403 });
        }
        const existingChrome = await findGoogleChrome();
        if (existingChrome) return NextResponse.json({ ok: true, alreadyInstalled: true, path: existingChrome });
        const noBuild = () => NextResponse.json(
          { error: `Google publishes no Linux build of Chrome for this box (${process.arch}).`, code: "chrome_no_build" },
          { status: 400 },
        );
        if (!googleChromeArchSupported()) return noBuild();
        const startedAt = Date.now();
        const journal = () => readRootStepJournalTail("google_chrome_install", { sinceMs: startedAt, lines: 40, timeoutMs: 10_000 })
          .then((t) => t.trim(), () => "");
        try {
          await startRootStep("google_chrome_install", { timeoutMs: 10 * 60_000 });
        } catch (err) {
          const tail = await journal();
          console.error("[browser/install-chrome] the google_chrome_install step failed:", err instanceof Error ? err.message : err, tail.slice(-2000));
          // What the owner reads: the launcher's own sentence when the root
          // side refused (it names the repair, or says this PC has no such
          // step), else the step's own WARNING line — never the sudo command
          // line execFile puts in its message.
          const e = err as { rootStepUnavailable?: boolean; killed?: boolean; message?: string };
          const warning = tail.split("\n").map((l) => l.trim()).filter((l) => l.startsWith("WARNING:")).at(-1)?.slice("WARNING:".length).trim();
          const said = e?.rootStepUnavailable && e.message
            ? e.message
            : e?.killed
              ? "The install is taking longer than ten minutes. It goes on by itself; open these settings again later."
              : warning || "Google Chrome could not be installed.";
          return NextResponse.json(
            { error: said, code: "chrome_install_failed", journalTail: tail.slice(-2000) },
            { status: 500 },
          );
        }
        const installed = await findGoogleChrome();
        if (installed) return NextResponse.json({ ok: true, path: installed });
        // The step ends cleanly where Google's repository has no build for this
        // architecture: say that, not "failed".
        const tail = await journal();
        if (/publishes no Linux build of Chrome/.test(tail)) return noBuild();
        return NextResponse.json(
          { error: "The install finished, but Google Chrome is not on this box.", code: "chrome_install_failed", journalTail: tail.slice(-2000) },
          { status: 500 },
        );
      }

      case "enable": {
        const desktop = await readDesktopBrowserConfig();
        const chromium = await checkChromium(desktop);
        if (!chromium.installed) {
          return NextResponse.json({ error: "Chromium not installed", code: "chromium_not_installed" }, { status: 400 });
        }

        await fs.mkdir(desktop.profileDir, { recursive: true });

        // Always-on edition: the profile dir above is the only preparation this
        // action can usefully do. Report the state as it already is instead of
        // reaching for a CLI that isn't installed here — see
        // integrationIsAlwaysOn(). The client hides the button on this edition;
        // this guard is what keeps a stale page or a direct call honest too.
        if (integrationIsAlwaysOn()) {
          return NextResponse.json({ ok: true, enabled: true, alwaysOn: true, profileDir: desktop.profileDir });
        }

        try {
          await runOpenclawConfigSet(["tools.profile", "full"]);
          await runOpenclawConfigSet(["tools.web.search.enabled", "true", "--json"]);
          await persistBrowserEnabled(true);
        } catch (err) {
          console.error("[browser] Failed to set tools config:", err);
          return NextResponse.json(
            { error: err instanceof Error ? err.message : "Failed to enable browser integration" },
            { status: 500 },
          );
        }

        let enableRestartOk = true;
        try {
          await restartGateway();
        } catch (err) {
          console.error("[browser] Gateway restart failed:", err);
          enableRestartOk = false;
        }

        return NextResponse.json({ ok: true, enabled: true, profileDir: desktop.profileDir, gatewayRestarted: enableRestartOk });
      }

      case "disable": {
        // Nothing to take away on an always-on edition: the browser tools are
        // part of the tool set the harness is given at boot, not a stored
        // preference. Say so plainly rather than report a success that changed
        // nothing.
        if (integrationIsAlwaysOn()) {
          return NextResponse.json(
            {
              error: "Browser integration is built into this edition and cannot be turned off.",
              enabled: true,
              alwaysOn: true,
            },
            { status: 400 },
          );
        }

        try {
          await runOpenclawConfigSet(["tools.profile", "coding"]);
          await persistBrowserEnabled(false);
        } catch (err) {
          console.error("[browser] Failed to unset tools config:", err);
          return NextResponse.json(
            { error: err instanceof Error ? err.message : "Failed to disable browser integration" },
            { status: 500 },
          );
        }

        let disableRestartOk = true;
        try {
          await restartGateway();
        } catch (err) {
          console.error("[browser] Gateway restart failed:", err);
          disableRestartOk = false;
        }

        return NextResponse.json({ ok: true, enabled: false, gatewayRestarted: disableRestartOk });
      }

      case "open-browser": {
        const desktop = await readDesktopBrowserConfig();
        const cdpPort = desktop.cdpPort;
        const endpoint = cdpEndpoint(desktop);
        // Already running means the CONFIGURED desktop browser answers — not
        // merely that something answers the CDP port (TASK-515: the agent's
        // headless browser satisfies a port probe, which made this button a
        // no-op that then reported success).
        const existing = await getBrowserStatus(desktop);
        if (existing.running && existing.cdpReady) {
          // Ours or the owner's own: bring its window forward instead of
          // answering "already running" over a window they may not be looking
          // at. The shared clean-start rule (src/lib/browser-clean-start.ts):
          // no blank tab and no second start page for a browser with a page.
          const focus = await focusRunningBrowser(cdpPort, await getBrowserStartUrl());
          return NextResponse.json({
            ok: true,
            alreadyRunning: true,
            pid: existing.pid,
            cdpPort,
            focused: focus === "focused",
          });
        }
        // The owner's browser is open on the configured profile but not on the
        // configured port. A second browser cannot share the profile, and the
        // locks below are that live browser's, not stale ones — so say what
        // would make it work rather than start anything.
        if (existing.running && existing.noRemoteDebugging) {
          return NextResponse.json(
            {
              error: `Your browser is open on ${desktop.profileDir} without remote debugging on port ${cdpPort}. Close it and press Open again, or start it with --remote-debugging-port=${cdpPort}.`,
              code: "profile_in_use",
            },
            { status: 409 },
          );
        }
        // Open on the owner's profile with the port, just not answering yet:
        // it is starting. Never a second browser on someone's profile — the
        // app's poll sees this one come up.
        if (existing.running && !desktop.ownProfile) {
          return NextResponse.json({ ok: true, pid: existing.pid, cdpPort, cdpReady: false });
        }

        const chromium = await checkChromium(desktop);
        if (!chromium.installed || !chromium.path) {
          if (chromium.configured) {
            return NextResponse.json(
              {
                error: `The browser named in CLAWBOX_BROWSER_EXECUTABLE (${chromium.path}) is not an executable file on this box.`,
                code: "configured_browser_missing",
              },
              { status: 400 },
            );
          }
          return NextResponse.json({ error: "Chromium not installed", code: "chromium_not_installed" }, { status: 400 });
        }
        // Refuse in no time rather than start a service that exits 1 and
        // answer "Browser failed to start. Check /tmp/clawbox-browser.log"
        // ten seconds later — a true sentence that names the wrong remedy.
        if (chromium.serviceSafe === false) {
          return NextResponse.json(
            {
              error: "Only the snap build of Chromium is installed, and a system service cannot start it. Install the Playwright Chromium runtime.",
              code: "chromium_not_service_safe",
            },
            { status: 400 },
          );
        }

        // A person's browser on the port — the owner's own, on another
        // profile — is never closed to make room: say the port is taken.
        if (existing.portTaken) {
          return NextResponse.json(
            {
              error: `Another browser is already using CDP port ${cdpPort}. Close it, or point ClawBox at it with CLAWBOX_BROWSER_PROFILE_DIR and CLAWBOX_BROWSER_CDP_PORT.`,
              code: "cdp_port_taken",
            },
            { status: 409 },
          );
        }

        // If the agent's headless browser holds the CDP port, the desktop
        // browser could start but never bind it — the two browsers would then
        // permanently diverge (separate profiles, separate logins). The owner
        // explicitly asked for a window, so close the headless one first; the
        // agent relaunches on demand and will attach to the desktop window,
        // which is the shared-browser state the panel describes. Only the
        // assistant's browser is ever closed here (isForeignCdpBrowserArgv).
        if (existing.agentBrowsing) {
          const cleared = await terminateForeignCdpBrowser(desktop);
          if (cleared > 0) console.log(`[browser] closed ${cleared} headless agent browser process(es) holding CDP :${cdpPort}`);
          // Wait for the port to actually free before launching against it. If
          // it never frees, fail honestly — starting the service anyway would
          // let the readiness probe mistake the foreign browser's answer for a
          // successful desktop launch, which is the exact lie this task removes.
          let portFree = false;
          for (let i = 0; i < 5; i++) {
            try {
              await fetch(`${endpoint}/json/version`, { signal: AbortSignal.timeout(1000) });
              await new Promise(r => setTimeout(r, 1000));
            } catch { portFree = true; break; }
          }
          if (!portFree) {
            return NextResponse.json(
              { error: `The assistant's background browser is still holding CDP port ${cdpPort}. Try again in a moment.` },
              { status: 409 },
            );
          }
        }

        await fs.mkdir(desktop.profileDir, { recursive: true });

        await cleanBrowserLocks(desktop);

        // systemd starts the browser, not us, so the owner's start page has to
        // be on disk before the unit runs — scripts/launch-browser.sh sources
        // this file the way it already sources the VNC display.
        await writeBrowserLaunchEnv(await getBrowserStartUrl());

        try {
          console.log(`[browser] Starting clawbox-browser.service (CDP port ${cdpPort})`);
          // Start dedicated service — runs as root, drops to clawbox via runuser
          await exec("/usr/bin/sudo", [
            "/usr/bin/systemctl", "start", "clawbox-browser.service",
          ], { timeout: 5000 }).catch((err) => {
            console.error("[browser] systemctl start failed:", err);
          });

          // Wait for CDP to become ready
          for (let i = 0; i < 10; i++) {
            await new Promise(r => setTimeout(r, 1000));
            try {
              const res = await fetch(`${endpoint}/json/version`, { signal: AbortSignal.timeout(1000) });
              if (res.ok) {
                const version = await res.json();
                return NextResponse.json({
                  ok: true,
                  cdpPort,
                  cdpReady: true,
                  browser: version.Browser || version.product,
                });
              }
            } catch {}
          }

          // CDP didn't respond but process might be running
          const status = await getBrowserStatus(desktop);
          if (status.running) {
            return NextResponse.json({ ok: true, pid: status.pid, cdpPort, cdpReady: false });
          }
          return NextResponse.json({ error: "Browser failed to start. Check /tmp/clawbox-browser.log" }, { status: 500 });
        } catch (err) {
          return NextResponse.json({ error: `Failed to launch browser: ${err instanceof Error ? err.message : "unknown"}` }, { status: 500 });
        }
      }

      case "close-browser": {
        const desktop = await readDesktopBrowserConfig();
        // The one browser of the box is the assistant's too: stopping it here
        // would end whatever the assistant is doing in it, and the keeper
        // would only start it again. The owner closes tabs, not the browser.
        if (!desktop.agentIsolated) {
          return NextResponse.json(
            {
              error: "This browser is shared with your assistant and stays running. Close the tabs you no longer need instead.",
              code: "shared_browser",
            },
            { status: 409 },
          );
        }
        // Close stops only what ClawBox started. On the owner's profile, a
        // browser the unit did not start is the one they opened themselves —
        // their tabs, their sign-ins — and it stays open.
        if (!desktop.ownProfile) {
          const running = await findClawboxBrowserPids(desktop);
          if (running.length > 0 && (await findBrowserPidsStartedByUnit(desktop)).length === 0) {
            return NextResponse.json(
              {
                error: "This browser was not started by ClawBox, so ClawBox leaves it open. Close it from its own window.",
                code: "not_started_by_clawbox",
              },
              { status: 409 },
            );
          }
        }
        try {
          await exec("/usr/bin/sudo", ["/usr/bin/systemctl", "stop", "clawbox-browser.service"], { timeout: 30000 });
        } catch (err) {
          // Non-fatal: the pkill + lock-cleanup fallback below still gets the
          // browser down. Log so ops can see if systemctl itself is wedged.
          console.warn("[browser] systemctl stop clawbox-browser.service failed:", err);
        }
        // Was `pkill -f "chrom.*--user-data-dir.*clawbox-browser"`. That matches
        // the regex against every process's full argv, and a chat turn runs as
        // `hermes chat -q <the user's message>` — so a message containing that
        // pattern made this call SIGTERM the turn answering it. Select by
        // executable + profile dir instead, which a message cannot forge.
        // Finding nothing is the happy path: the unit's KillMode=control-group
        // has usually already reaped the tree. Signal failures are swallowed by
        // terminateClawboxBrowser, so there is nothing here to catch.
        // On the owner's profile only processes the unit started are
        // signalled (terminateClawboxBrowser), so one they open from their
        // desktop meanwhile is not taken down with it.
        const signalled = await terminateClawboxBrowser(desktop);
        if (signalled > 0) {
          console.log(`[browser] terminated ${signalled} leftover browser process(es)`);
        }
        await new Promise(r => setTimeout(r, 1000));
        await cleanBrowserLocks(desktop);
        return NextResponse.json({ ok: true });
      }

      case "restart-browser": {
        // Settings → Browser's "Restart now", after the owner picked another
        // browser or profile: the pick applies at the next start. OWNER ONLY —
        // it ends whatever the assistant is doing in the browser — and only
        // for a browser ClawBox's unit started: stopping the unit stops its
        // own cgroup and nothing else, so a browser the owner opened
        // themselves is never closed by this.
        if (!(await hasOwnerSession(req))) {
          return NextResponse.json({ error: "Restarting the browser needs the owner's signed-in browser session.", code: "owner_only" }, { status: 403 });
        }
        const unitRunning = await exec("systemctl", ["is-active", "--quiet", BROWSER_UNIT], { timeout: 5000 }).then(() => true, () => false);
        if (!unitRunning) {
          return NextResponse.json(
            { error: "ClawBox's own browser is not running — nothing is running, or the browser open now was not started by ClawBox — so there is nothing for ClawBox to restart. Your choice takes effect the next time the browser starts.", code: "restart_not_ours" },
            { status: 409 },
          );
        }
        // The new pick has to be one Open can start, BEFORE anything stops:
        // otherwise the restart would end the running browser and leave none.
        const next = await readDesktopBrowserConfig();
        const nextChromium = await checkChromium(next);
        if (!nextChromium.installed || !nextChromium.path || nextChromium.serviceSafe === false) {
          return NextResponse.json(
            nextChromium.configured
              ? { error: `The browser named in CLAWBOX_BROWSER_EXECUTABLE (${nextChromium.path}) is not an executable file on this box.`, code: "configured_browser_missing" }
              : nextChromium.serviceSafe === false
                ? { error: "Only the snap build of Chromium is installed, and a system service cannot start it.", code: "chromium_not_service_safe" }
                : { error: "Chromium not installed", code: "chromium_not_installed" },
            { status: 400 },
          );
        }
        // The picked profile open in a browser the owner started without
        // remote debugging: Open could only refuse, so nothing is stopped.
        const nextState = await getBrowserStatus(next);
        if (nextState.running && nextState.noRemoteDebugging && nextState.external) {
          return NextResponse.json(
            {
              error: `Your browser is open on ${next.profileDir} without remote debugging on port ${next.cdpPort}. Close it, then press Open.`,
              code: "profile_in_use",
            },
            { status: 409 },
          );
        }
        // The picked port held by a browser the owner started — answering yet
        // or not: Open could not start on it (cdp_port_taken), so nothing is
        // stopped. A holder the unit started is the browser this restart
        // stops, and frees the port.
        if (!nextState.running) {
          const { other } = await findCdpPortHolders(next);
          const byUnit = await Promise.all(other.map((pid) => isStartedByBrowserUnit(pid)));
          if (byUnit.some((started) => !started)) {
            return NextResponse.json(
              {
                error: `Another browser is already using CDP port ${next.cdpPort}. Close it, or point ClawBox at it with CLAWBOX_BROWSER_PROFILE_DIR and CLAWBOX_BROWSER_CDP_PORT.`,
                code: "cdp_port_taken",
              },
              { status: 409 },
            );
          }
        }
        try {
          await exec("/usr/bin/sudo", ["/usr/bin/systemctl", "stop", "clawbox-browser.service"], { timeout: 30000 });
        } catch (err) {
          console.warn("[browser] systemctl stop clawbox-browser.service failed:", err);
          return NextResponse.json({ error: "Could not stop the browser to restart it." }, { status: 500 });
        }
        // Then exactly what Open does, on the configuration as it is now.
        const headers = new Headers(req.headers);
        headers.delete("content-length");
        return POST(new Request(req.url, { method: "POST", headers, body: JSON.stringify({ action: "open-browser" }) }));
      }

      default:
        return NextResponse.json({ error: `Unknown action: ${action}` }, { status: 400 });
    }
  } catch (err) {
    return NextResponse.json({ error: err instanceof Error ? err.message : "Request failed" }, { status: 500 });
  }
}
