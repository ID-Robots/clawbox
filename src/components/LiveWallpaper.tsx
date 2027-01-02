"use client";

import { useEffect, useRef, useState, type Ref } from "react";
import { screenAt, type DeskScreen } from "@/lib/desktop-screens";
import { LIVE_WALLPAPER_SANDBOX } from "@/lib/live-wallpapers";

/**
 * The live wallpaper (TASK-3678, TASK-4163): one small page (src/lib/live-wallpapers.ts)
 * drawn in a frame in the desktop's wallpaper layer, behind the icons and the
 * windows.
 *
 * The owner picks it in Settings → Look and language; the desktop stores it as
 * `wp_live` with the other appearance preferences, and a box that holds
 * none (or `""`) has no live wallpaper at all. A Jetson's graphics chip is
 * shared with everything else the box does, so the frame exists only while
 * someone can see it: it is REMOVED — not hidden, which would keep the page's
 * animation loop and its GPU contexts alive — while the page is hidden and
 * while a maximized or full-screen window covers the desktop, and drawn again
 * when it is uncovered.
 */

/**
 * Do maximized windows cover the desktop? On one screen, any maximized window
 * that is not minimized does. Over a row of monitors a maximized window fills
 * only the monitor it is on — judged by the point ChromeWindow's `anchorOf`
 * uses — so the desktop is covered only once every monitor has one. A window
 * whose place is not known yet counts as covering it all.
 */
export function coveredByMaximized(
  windows: readonly { minimized: boolean; maximized?: boolean; x?: number; y?: number; width?: number; height?: number }[],
  screens: readonly DeskScreen[] | null,
): boolean {
  const maximized = windows.filter((w) => w.maximized && !w.minimized);
  if (maximized.length === 0) return false;
  if (!screens || screens.length < 2) return true;
  const covered = new Set<string>();
  for (const w of maximized) {
    if (w.x === undefined || w.y === undefined || w.width === undefined || w.height === undefined) return true;
    covered.add(screenAt(w.x + w.width / 2, w.y + Math.min(w.height / 2, 18)).id);
  }
  return screens.every((s) => covered.has(s.id));
}

/** The frame of one, on the desktop and in the preview of a new one: it takes no click and no focus. */
export function LiveWallpaperFrame({ url, title, opacity = 100, ref }: { url: string; title: string; opacity?: number; ref?: Ref<HTMLIFrameElement> }) {
  return (
    <iframe
      ref={ref}
      src={url}
      title={title}
      tabIndex={-1}
      inert
      aria-hidden="true"
      sandbox={LIVE_WALLPAPER_SANDBOX}
      className="absolute inset-0 w-full h-full"
      style={{ border: "none", pointerEvents: "none", opacity: opacity / 100 }}
    />
  );
}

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

export default function LiveWallpaper({ url, covered, opacity, bgColor, title, onFailed }: {
  /** The chosen one's page (`liveWallpaperUrl`), or null when none is chosen. */
  url: string | null;
  /** A maximized or full-screen window is over the desktop. */
  covered: boolean;
  /** 0–100, the same `wp_opacity` a picture wallpaper is painted at. */
  opacity: number;
  /** Shows through where the frame is not opaque, as under a picture. */
  bgColor: string;
  title: string;
  /** A drawing the owner's AI wrote says that it cannot be drawn (own-live-wallpaper-page.ts). */
  onFailed?: () => void;
}) {
  const visible = usePageVisible();
  const frame = useRef<HTMLIFrameElement>(null);
  useEffect(() => {
    if (!onFailed) return;
    const onMessage = (event: MessageEvent) => {
      // From this frame only, whose sandbox gives it no origin of its own.
      if (event.origin !== "null" || !event.source || event.source !== frame.current?.contentWindow) return;
      if ((event.data as { clawboxWallpaper?: { failed?: unknown } } | null)?.clawboxWallpaper?.failed) onFailed();
    };
    window.addEventListener("message", onMessage);
    return () => window.removeEventListener("message", onMessage);
  }, [onFailed]);
  if (!url || covered || !visible) return null;
  return (
    <div data-testid="live-wallpaper" className="absolute inset-0 z-0 pointer-events-none" style={{ backgroundColor: bgColor }}>
      <LiveWallpaperFrame ref={frame} url={url} title={title} opacity={opacity} />
    </div>
  );
}
