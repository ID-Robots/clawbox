"use client";

import { useEffect, useState } from "react";
import { openInKiosk } from "@/lib/kiosk-tabs-client";

/**
 * The desktop's side of /setup-api/desktop/chrome (src/lib/desktop-chrome.ts):
 * the Google Chrome icon, which opens the owner's own Chrome as a native window
 * on the ClawBox Desktop session's screen.
 *
 * The native window opens only on that screen. The server says whether the
 * session is up; the page says whether it IS that screen — the session's
 * desktop is loaded from the box itself (`http://localhost/`), while a phone or
 * a laptop on the LAN reaches the box by its address, and a native window from
 * there would start a browser on a screen across the room.
 *
 * Every other desktop (a Jetson, a laptop or a phone over the LAN or the
 * tunnel, a box whose session is not up) draws the same icon as a plain link
 * (`link`): a click opens Google in a new browser tab, like any other external
 * page, and never asks the server to start Chrome.
 *
 * On that screen the icon is drawn whether or not the box has a Chrome to
 * start. Without one a click is not a dead icon and not the kiosk's own
 * browser: it raises a toast that says Chrome is not installed and how to get
 * it (`onMissing`).
 */

export const DESKTOP_CHROME_APP_ID = "chrome";
export const DESKTOP_CHROME_URL = "/setup-api/desktop/chrome";
const FALLBACK_URL = "https://www.google.com/";

const LOOPBACK_HOSTS = new Set(["localhost", "127.0.0.1", "[::1]", "::1"]);

/**
 * What the desktop draws for Google Chrome: no icon yet (`hidden`, a page
 * loaded from the box while the GET has not answered, or may not be sent — so
 * the session's own screen never shows the link first), an icon that opens it
 * (`ready`), an icon whose click says it is not installed (`missing`), or an
 * icon that is a plain link to Google (`link`, everywhere else).
 */
export type DesktopChromeState = "hidden" | "link" | "ready" | "missing";

/** Is this page loaded from the box itself (the session's own screen)? */
export function onBoxScreen(hostname: string = typeof window === "undefined" ? "" : window.location.hostname): boolean {
  return LOOPBACK_HOSTS.has(hostname.toLowerCase());
}

/**
 * The GET's answer as the icon's state. An answer without `installed` comes
 * from a server that only ever said `available` with a Chrome to start.
 */
export function desktopChromeState(body: unknown): DesktopChromeState {
  if (!body || typeof body !== "object") return "link";
  const { available, installed } = body as { available?: unknown; installed?: unknown };
  if (available !== true) return "link";
  return installed === false ? "missing" : "ready";
}

/**
 * How the Google Chrome icon is drawn on this desktop. Off the box's own
 * screen a link at once; on it, the server is asked once, when `enabled`.
 */
export function useDesktopChrome(enabled: boolean): DesktopChromeState {
  const [state, setState] = useState<DesktopChromeState>(() => (onBoxScreen() ? "hidden" : "link"));
  useEffect(() => {
    if (!enabled || !onBoxScreen()) return;
    let cancelled = false;
    fetch(DESKTOP_CHROME_URL, { cache: "no-store" })
      .then((r) => (r.ok ? r.json() : null))
      .then((d: unknown) => {
        if (!cancelled) setState(desktopChromeState(d));
      })
      .catch(() => {
        if (!cancelled) setState("link");
      });
    return () => {
      cancelled = true;
    };
  }, [enabled]);
  return state;
}

export interface OpenDesktopChromeOptions {
  /** The page to open; Google when absent. */
  url?: string;
  /** What the icon was drawn as. `missing` never falls back to the kiosk's browser; `link` never asks the server to start Chrome. */
  state?: DesktopChromeState;
  /** Told instead of opening anything when the box has no Chrome to start. */
  onMissing?: () => void;
}

/**
 * Open Google Chrome on the screen.
 *
 * The server is asked on every click, also for an icon drawn as `missing`: a
 * Chrome installed since the page loaded opens on the next click, and one
 * removed since is reported. When the box has none, `onMissing` is called and
 * nothing is opened. When the server cannot open it for any other reason (the
 * session went away under the page), the page opens one the ordinary way, so
 * a click is never a dead icon. The icon's own `missing` stands in only when
 * no answer came back at all: a server that answered anything else (a Chrome
 * installed since, that then failed to start) has said Chrome is there.
 *
 * An icon drawn as `link` is not that: the page opens in a new browser tab
 * the way every other external page does (`openInKiosk`), before anything is
 * awaited, so the click's own gesture opens it.
 */
export async function openDesktopChrome({ url, state = "ready", onMissing }: OpenDesktopChromeOptions = {}): Promise<void> {
  if (state === "link") {
    openInKiosk(url || FALLBACK_URL);
    return;
  }
  let answered = false;
  try {
    const r = await fetch(DESKTOP_CHROME_URL, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(url ? { url } : {}),
    });
    if (r.ok) return;
    const body: unknown = await r.json().catch(() => null);
    if (desktopChromeState(body) === "missing") {
      onMissing?.();
      return;
    }
    answered = !!body && typeof body === "object" && typeof (body as { available?: unknown }).available === "boolean";
  } catch {
    // fall through
  }
  if (state === "missing" && !answered) {
    onMissing?.();
    return;
  }
  window.open(url || FALLBACK_URL, "_blank", "noopener");
}
