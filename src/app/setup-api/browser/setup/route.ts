export const dynamic = "force-dynamic";

import { NextResponse } from "next/server";
import { execFile } from "child_process";
import { promisify } from "util";
import { hasPersonSession } from "@/lib/owner-session";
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
import { listBrowserChoices } from "@/lib/browser-choices";
import { BROWSER_UNIT, EXECUTABLE_KEY, environmentLocks, readDesktopBrowserConfig } from "@/lib/desktop-browser-config";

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
 * GET → what Settings → Browser lists: the browsers on this box (which one is
 * in use), which keys the environment locks, and whether the running browser
 * is one ClawBox started (the only one it offers to restart).
 *
 * Owner only, like the POST: it names the owner's browsers and folders, and
 * none of it is the agent's to read through its bearer.
 */
export async function GET(request: Request) {
  if (!(await hasPersonSession(request))) {
    return NextResponse.json(
      { error: "The browser settings need a signed-in browser session.", code: "owner_only" },
      { status: 403 },
    );
  }
  try {
    const config = await readDesktopBrowserConfig();
    const [browsers, startedByClawbox] = await Promise.all([
      listBrowserChoices({ configured: config.executable }),
      unitBrowserRunning(),
    ]);
    return NextResponse.json(
      { browsers, locked: environmentLocks(), startedByClawbox },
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
 * POST { setupComplete?, autoOpen?, startUrl?, executable? } → { setupComplete, autoOpen, startUrl }
 * (plus `appliesOnNextStart` and `restartOffered` when the browser pick changed).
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
  const body = parsed as { setupComplete?: unknown; autoOpen?: unknown; startUrl?: unknown; executable?: unknown };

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
    if (changedBrowser) await writeBrowserChoice(choice);
    return NextResponse.json(
      {
        setupComplete: await readBrowserSetupFlag(),
        autoOpen: await getBrowserAutoOpen(),
        startUrl: await getBrowserStartUrl(),
        ...(changedBrowser ? { appliesOnNextStart: true, restartOffered: await unitBrowserRunning() } : {}),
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
