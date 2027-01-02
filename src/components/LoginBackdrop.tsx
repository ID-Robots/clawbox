"use client";

import { useEffect, useState } from "react";
import LiveWallpaper from "@/components/LiveWallpaper";
import { DEEP_SPACE_WALLPAPER_ID, builtinWallpapers } from "@/lib/builtin-wallpapers";
import { useT } from "@/lib/i18n";
import { LOGIN_WALLPAPER_FILE, type LoginWallpaper } from "@/lib/login-screen";

const FITS = { fill: "cover", fit: "contain", center: "none" } as const;

/**
 * The wallpaper the owner shows on the sign-in screen too (TASK-4249), or null:
 * none, not known yet, or it did not load. Then the screen is as it always was,
 * and signing in waits for none of it.
 */
export function useLoginWallpaper(): { wallpaper: LoginWallpaper | null; drop: () => void } {
  const [wallpaper, setWallpaper] = useState<LoginWallpaper | null>(null);
  useEffect(() => {
    let here = true;
    fetch("/login-api/wallpaper", { cache: "no-store" })
      .then((res) => (res.ok ? res.json() : null))
      .then((said: { wallpaper?: LoginWallpaper | null } | null) => { if (here && said?.wallpaper?.kind) setWallpaper(said.wallpaper); })
      .catch(() => {});
    return () => { here = false; };
  }, []);
  return { wallpaper, drop: () => setWallpaper(null) };
}

/** Drawn as the desktop draws it, under the form: a live one in the desktop's own sandboxed frame, which takes no click and no key. */
export default function LoginBackdrop({ wallpaper, onFailed }: { wallpaper: LoginWallpaper; onFailed: () => void }) {
  const { t } = useT();
  const { kind, fit, opacity, color } = wallpaper;
  // A picture is shown once it is there: no black screen while a slow line brings it.
  const [loaded, setLoaded] = useState(false);
  if (kind === "live") return <LiveWallpaper url={LOGIN_WALLPAPER_FILE} covered={false} opacity={opacity} bgColor={color} title={t("settings.liveWallpaper")} onFailed={onFailed} />;
  if (kind === "stars") {
    const space = builtinWallpapers(null).find((one) => one.id === DEEP_SPACE_WALLPAPER_ID);
    return <div data-testid="login-wallpaper" className={`absolute inset-0 z-0 pointer-events-none ${space?.gradient}`}><div className="absolute inset-0 bg-stars" /></div>;
  }
  return (
    <div data-testid="login-wallpaper" className="absolute inset-0 z-0 pointer-events-none" style={{ backgroundColor: color, visibility: loaded ? undefined : "hidden" }}>
      {/* eslint-disable-next-line @next/next/no-img-element */}
      <img src={LOGIN_WALLPAPER_FILE} alt="" draggable={false} onLoad={() => setLoaded(true)} onError={onFailed} className="absolute inset-0 w-full h-full" style={{ objectFit: FITS[fit], opacity: opacity / 100 }} />
    </div>
  );
}

/** What keeps the form readable on any wallpaper: a plate in the page's own ground, behind what it is put in and a little wider. */
export function LoginPlate({ className }: { className: string }) {
  return <div aria-hidden="true" data-testid="login-plate" className={`absolute -z-10 rounded-3xl pointer-events-none ${className}`} style={{ background: "color-mix(in srgb, var(--ground) 94%, transparent)" }} />;
}
