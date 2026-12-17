"use client";

import { useEffect, useState } from "react";
import { isProxiedAppUrl } from "@/lib/webapp-sandbox";

/**
 * The live wallpaper (TASK-3678): one installed webapp drawn in a frame in the
 * desktop's wallpaper layer, behind the icons and the windows.
 *
 * The owner picks it in Settings → Appearance; the desktop stores the app's id
 * as `wp_live` with the other appearance preferences, and a box that holds
 * none (or `""`) has no live wallpaper at all. A Jetson's graphics chip is
 * shared with everything else the box does, so the frame exists only while
 * someone can see it: it is REMOVED — not hidden, which would keep the app's
 * animation loop and its GPU contexts alive — while the page is hidden and
 * while a maximized or full-screen window covers the desktop, and drawn again
 * when it is uncovered.
 */

/** Asks the app for its HUD-free mode (the Store's Solar System tours slowly). */
export function liveWallpaperSrc(url: string): string {
  const at = url.indexOf("#");
  const base = at < 0 ? url : url.slice(0, at);
  const hash = at < 0 ? "" : url.slice(at);
  const sep = !base.includes("?") ? "?" : base.endsWith("?") || base.endsWith("&") ? "" : "&";
  return `${base}${sep}screensaver=1${hash}`;
}

// Scripts only. A wallpaper is never interacted with, so it needs no forms,
// popups or modals — an `alert()` from it would stop the whole desktop. A
// project served under /apps/<id>/ gets no attribute, exactly as in
// WebappFrame: a sandboxed frame's navigation carries no cookie, and the proxy
// serves that document under a CSP sandbox of its own instead.
const LIVE_WALLPAPER_SANDBOX = "allow-scripts";

function usePageVisible(): boolean {
  const [visible, setVisible] = useState(() => typeof document === "undefined" || document.visibilityState !== "hidden");
  useEffect(() => {
    const onChange = () => setVisible(document.visibilityState !== "hidden");
    onChange();
    document.addEventListener("visibilitychange", onChange);
    return () => document.removeEventListener("visibilitychange", onChange);
  }, []);
  return visible;
}

export default function LiveWallpaper({ url, covered, opacity, bgColor, title }: {
  /** The chosen app's `webappUrl`, or null when no live wallpaper is chosen. */
  url: string | null;
  /** A maximized or full-screen window is over the desktop. */
  covered: boolean;
  /** 0–100, the same `wp_opacity` a picture wallpaper is painted at. */
  opacity: number;
  /** Shows through where the frame is not opaque, as under a picture. */
  bgColor: string;
  title: string;
}) {
  const visible = usePageVisible();
  if (!url || covered || !visible) return null;
  return (
    <div data-testid="live-wallpaper" className="absolute inset-0 z-0 pointer-events-none" style={{ backgroundColor: bgColor }}>
      <iframe
        src={liveWallpaperSrc(url)}
        title={title}
        tabIndex={-1}
        inert
        aria-hidden="true"
        sandbox={isProxiedAppUrl(url) ? undefined : LIVE_WALLPAPER_SANDBOX}
        className="absolute inset-0 w-full h-full"
        style={{ border: "none", pointerEvents: "none", opacity: opacity / 100 }}
      />
    </div>
  );
}
