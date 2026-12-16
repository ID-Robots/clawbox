export const dynamic = "force-dynamic";

import { NextResponse } from "next/server";
import { execFile } from "child_process";
import { promisify } from "util";
import { hasOwnerSession, hasPersonSession } from "@/lib/owner-session";
import { isSameOriginRequest } from "@/lib/same-origin";
import {
  getBrowserAutoOpen,
  getBrowserStartUrl,
  normalizeStartUrl,
  readBrowserSetupFlag,
  setBrowserAutoOpen,
  setBrowserSetupComplete,
  setBrowserStartUrl,
  writeBrowserChoice,
  writeBrowserLaunchEnv,
  type BrowserChoiceKey,
} from "@/lib/browser-setup";
import {
  extensionInProfile,
  findGoogleChrome,
  googleChromeArchSupported,
  inspectProfile,
  isChromeDefaultDataDir,
  listBrowserChoices,
  listBrowserSessions,
  unpackedExtensionId,
  vaultExtensionDir,
} from "@/lib/browser-choices";
import { readBrowserDefaultRecord, recordOwnerBrowserChoice, withBrowserChoiceLock } from "@/lib/browser-default";
import {
  BROWSER_UNIT,
  CDP_PORT_KEY,
  DEFAULT_CDP_PORT,
  EXECUTABLE_KEY,
  PROFILE_DIR_KEY,
  defaultProfileDir,
  environmentLocks,
  normalizeProfileDir,
  readDesktopBrowserConfig,
} from "@/lib/desktop-browser-config";
import { isProtectedContainer, isProtectedFilePath } from "@/lib/file-guard";
import { rootStepImplementedHere } from "@/lib/root-step-runner";

const exec = promisify(execFile);

/**
 * Is a browser ClawBox STARTED running now — the unit's own, in its cgroup?
 * Only that one may be offered a restart: a browser the owner started is
 * theirs to close, and a pick reaches it the next time it starts.
 */
async function unitBrowserRunning(): Promise<boolean> {
  try {
    await exec("systemctl", ["is-active", "--quiet", BROWSER_UNIT], { timeout: 5000 });
    return true;
  } catch {
    return false;
  }
}

/**
 * GET → what Settings → Browser lists: the browsers on this box and the
 * browser sessions in ~/.config (which ones are in use, which are open now and
 * on what debugging port), which keys the environment locks, and whether the
 * running browser is one ClawBox started (the only one it offers to restart).
 *
 * Owner only, like the POST: it names the owner's browsers and folders, and
 * none of it is the agent's to read through its bearer.
 */
export async function GET(request: Request) {
  if (!(await hasOwnerSession(request))) {
    return NextResponse.json(
      { error: "The browser settings need the owner's signed-in browser session.", code: "owner_only" },
      { status: 403 },
    );
  }
  try {
    const config = await readDesktopBrowserConfig();
    const [browsers, sessions, startedByClawbox, chromePath, extensionDir, chromeDefault] = await Promise.all([
      listBrowserChoices({ configured: config.executable }),
      listBrowserSessions({ configured: config.profileDir }),
      unitBrowserRunning(),
      findGoogleChrome(),
      vaultExtensionDir(),
      readBrowserDefaultRecord().catch(() => null),
    ]);
    // Google Chrome: there, or offered to install where Google builds it.
    // `stepAvailable` false: this PC's install has no google_chrome_install
    // step (the x64 desktop integration), so the button would only be refused.
    // `defaultInstall`: a new box's own Chrome install (src/lib/browser-default.ts)
    // running, or why it left the box on ClawBox's Chromium — while that is still
    // why: an install's failure no longer is once Chrome is here (the Install
    // button above put it there); one naming the Chrome it left unselected is.
    const chromeDefaultStands = chromeDefault !== null && (
      chromeDefault.outcome === "installing"
      || ((chromeDefault.outcome === "failed" || chromeDefault.outcome === "pending")
        && (chromePath === null || chromeDefault.executable !== undefined)));
    const chrome = {
      installed: chromePath !== null,
      archSupported: googleChromeArchSupported(),
      arch: process.arch,
      stepAvailable: rootStepImplementedHere("google_chrome_install") !== false,
      defaultInstall: chromeDefault && chromeDefaultStands
        ? { outcome: chromeDefault.outcome as "installing" | "failed" | "pending", reason: chromeDefault.reason ?? null }
        : null,
    };
    // ClawBox Vault's extension: branded Chrome ignores --load-extension, so
    // the panel says how to load it once by hand — until the profile has it.
    const extensionId = extensionDir ? await unpackedExtensionId(extensionDir) : null;
    const vault = {
      extensionDir,
      extensionId,
      inProfile: extensionId ? await extensionInProfile(config.profileDir, extensionId) : false,
    };
    return NextResponse.json(
      { browsers, sessions, cdpPort: config.cdpPort, locked: environmentLocks(), startedByClawbox, chrome, vault },
      { headers: { "Cache-Control": "no-store" } },
    );
  } catch (err) {
    console.warn("[setup-api/browser/setup] could not list the browsers:", err instanceof Error ? err.message : err);
    return NextResponse.json({ error: "Could not read the browsers on this box.", code: "read_failed" }, { status: 500 });
  }
}

/**
 * What the OWNER decides about the browser app: the wizard's completion flag,
 * whether opening the app opens Chromium, and the start page.
 *
 * OWNER ONLY, like ClawKeep's and Memory Shard's setup routes: middleware
 * admits the MCP bearer on every /setup-api route, and none of these three is
 * the agent's to change — the auto-open switch in particular exists because
 * `ui_open_app("browser")` is a tool call, and a tool that could also turn the
 * switch back on would make the owner's "no" temporary.
 *
 * POST { setupComplete?, autoOpen?, startUrl?, executable?, profileDir? } → { setupComplete, autoOpen, startUrl }
 * (plus `appliesOnNextStart`, `restartOffered`, `cdpPort` and `portTaken` when the browser or session pick changed).
 */
export async function POST(request: Request) {
  if (!(await hasPersonSession(request))) {
    return NextResponse.json(
      { error: "Changing the browser settings needs a signed-in browser session.", code: "owner_only" },
      { status: 403 },
    );
  }
  // And from OUR page: the cookie rides on a POST any other site fires at the
  // box, and a `text/plain` body needs no preflight (same-origin.ts).
  if (!isSameOriginRequest(request)) {
    return NextResponse.json(
      { error: "The browser settings only change from this ClawBox's own pages.", code: "cross_origin" },
      { status: 403 },
    );
  }

  let parsed: unknown;
  try {
    parsed = await request.json();
  } catch {
    return NextResponse.json({ error: "Invalid request body", code: "bad_body" }, { status: 400 });
  }
  // A literal `null` body — and an array, and a number — parses without going
  // near the catch above, so reading a field off one of them threw outside
  // this route's own error handling and the caller got a framework 500 where
  // the 400 it defines was already promised.
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
    return NextResponse.json({ error: "Invalid request body", code: "bad_body" }, { status: 400 });
  }
  const body = parsed as { setupComplete?: unknown; autoOpen?: unknown; startUrl?: unknown; executable?: unknown; profileDir?: unknown };
  // Which browser and which session open on the shared screen: the OWNER's, not
  // any signed-in person's.
  if ((body.executable !== undefined || body.profileDir !== undefined) && !(await hasOwnerSession(request))) {
    return NextResponse.json(
      { error: "Choosing the browser needs the owner's signed-in browser session.", code: "owner_only" },
      { status: 403 },
    );
  }

  // Which browser: null is ClawBox's own Chromium (the key removed), anything
  // else must be one of the browsers this box lists — never a path a request
  // makes up, since it is what systemd starts. A key the environment sets
  // wins over the file, so writing it would change nothing: refused, and the
  // panel shows it locked.
  const choice: Partial<Record<BrowserChoiceKey, string | null>> = {};
  if (body.executable !== undefined) {
    if (body.executable !== null && typeof body.executable !== "string") {
      return NextResponse.json({ error: "Expected executable to be a path or null.", code: "bad_body" }, { status: 400 });
    }
    if (environmentLocks().executable) {
      return NextResponse.json(
        { error: `${EXECUTABLE_KEY} is set in the environment, which wins over Settings. Change it there.`, code: "locked" },
        { status: 409 },
      );
    }
    if (body.executable !== null) {
      const config = await readDesktopBrowserConfig();
      const listed = (await listBrowserChoices({ configured: config.executable }))
        .find((b) => b.path !== null && b.path === body.executable);
      if (!listed || !listed.usable) {
        return NextResponse.json(
          { error: "That browser is not one this box can start. Pick one from the list.", code: "bad_browser" },
          { status: 400 },
        );
      }
    }
    choice[EXECUTABLE_KEY] = body.executable;
  }

  // Which session: null (or ClawBox's own folder) is ClawBox's own profile,
  // the key removed; anything else is an absolute folder by the launch rules
  // (desktop-browser-config.ts, the same in bash) — and not a secret store or
  // a folder holding one, which a browser would write its profile into. A
  // session open right now with remote debugging brings its port along, so
  // Open finds and focuses that browser instead of starting a second one on
  // its profile; any other pick puts the port back to the default.
  let takenPort: number | null = null;
  if (body.profileDir !== undefined) {
    if (body.profileDir !== null && typeof body.profileDir !== "string") {
      return NextResponse.json({ error: "Expected profileDir to be a folder or null.", code: "bad_body" }, { status: 400 });
    }
    const locks = environmentLocks();
    if (locks.profileDir) {
      return NextResponse.json(
        { error: `${PROFILE_DIR_KEY} is set in the environment, which wins over Settings. Change it there.`, code: "locked" },
        { status: 409 },
      );
    }
    let dir: string | null = null;
    if (body.profileDir !== null && body.profileDir.trim() !== "") {
      dir = normalizeProfileDir(body.profileDir);
      if (!dir || isProtectedFilePath(dir) || isProtectedContainer(dir)) {
        return NextResponse.json(
          { error: "The browser profile has to be an absolute folder without spaces or quotes, and not one that holds this box's secrets.", code: "bad_profile" },
          { status: 400 },
        );
      }
      // Google Chrome's own default folder: Chrome refuses remote debugging
      // there, so the shared browser would start and the assistant never reach it.
      if (await isChromeDefaultDataDir(dir)) {
        return NextResponse.json(
          { error: "Google Chrome does not let the assistant control its default profile. Use ClawBox's own profile or a folder of your own.", code: "chrome_default_profile" },
          { status: 400 },
        );
      }
      if (dir === defaultProfileDir()) dir = null;
    }
    choice[PROFILE_DIR_KEY] = dir;
    if (!locks.cdpPort) {
      takenPort = dir ? (await inspectProfile(dir)).debugPort : null;
      choice[CDP_PORT_KEY] = takenPort !== null && takenPort !== DEFAULT_CDP_PORT ? String(takenPort) : null;
    }
  }

  if (body.setupComplete !== undefined && typeof body.setupComplete !== "boolean") {
    return NextResponse.json({ error: "Expected setupComplete to be true or false.", code: "bad_body" }, { status: 400 });
  }
  if (body.autoOpen !== undefined && typeof body.autoOpen !== "boolean") {
    return NextResponse.json({ error: "Expected autoOpen to be true or false.", code: "bad_body" }, { status: 400 });
  }
  // `null` is how the owner clears the start page back to the default; a
  // string that is neither about:blank nor an http(s) address is a refusal,
  // because Chromium would happily open a `file://` one on the screen the
  // agent screenshots.
  let startUrl: string | null | undefined;
  if (body.startUrl !== undefined) {
    if (body.startUrl === null || (typeof body.startUrl === "string" && body.startUrl.trim() === "")) {
      startUrl = null;
    } else {
      const normalized = normalizeStartUrl(body.startUrl);
      if (!normalized) {
        return NextResponse.json(
          { error: "The start page has to be about:blank or a web address beginning with http:// or https://.", code: "bad_start_url" },
          { status: 400 },
        );
      }
      startUrl = normalized;
    }
  }

  try {
    if (typeof body.setupComplete === "boolean") await setBrowserSetupComplete(body.setupComplete);
    if (typeof body.autoOpen === "boolean") await setBrowserAutoOpen(body.autoOpen);
    if (startUrl !== undefined) {
      // Written through to the launch script now as well as at every open, so
      // a browser started by anything else — the service on boot, the agent —
      // lands where the owner just said.
      await writeBrowserLaunchEnv(await setBrowserStartUrl(startUrl));
    }
    // Read by the launch script at the browser's next start: nothing running
    // is stopped or touched here.
    const changedBrowser = Object.keys(choice).length > 0;
    // Ahead of the write: a new box's default job (src/lib/browser-default.ts)
    // sees the owner's pick, ClawBox's Chromium included, and never replaces it
    // — under the job's own lock, so it never lands between its check and write.
    if (changedBrowser) {
      await withBrowserChoiceLock(async () => {
        if (EXECUTABLE_KEY in choice) {
          await recordOwnerBrowserChoice().catch((err) => {
            console.warn("[browser] Could not record the owner's browser pick:", err instanceof Error ? err.message : err);
          });
        }
        await writeBrowserChoice(choice);
      });
    }
    return NextResponse.json(
      {
        setupComplete: await readBrowserSetupFlag(),
        autoOpen: await getBrowserAutoOpen(),
        startUrl: await getBrowserStartUrl(),
        ...(changedBrowser
          ? {
            appliesOnNextStart: true,
            restartOffered: await unitBrowserRunning(),
            cdpPort: (await readDesktopBrowserConfig()).cdpPort,
            // The port the picked session brought along, only when it was written.
            portTaken: choice[CDP_PORT_KEY] ? takenPort : null,
          }
          : {}),
      },
      { headers: { "Cache-Control": "no-store" } },
    );
  } catch (err) {
    console.warn("[setup-api/browser/setup] could not save:", err instanceof Error ? err.message : err);
    return NextResponse.json(
      { error: "Could not save the browser settings.", code: "write_failed" },
      { status: 500, headers: { "Cache-Control": "no-store" } },
    );
  }
}
