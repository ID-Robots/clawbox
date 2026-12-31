/**
 * The live wallpapers (TASK-4163): which there are, where each one's page and
 * still picture are, and how a page is kept apart from the desktop.
 *
 * `wp_live` holds `live:<id>` for one that ships with ClawBox
 * (public/live-wallpapers/) and `own:<id>` for one the box's AI made
 * (own-live-wallpapers.ts). Before 4.6 it held an installed app's id. Those
 * name nothing here, so they count as Off: an app's id has no colon.
 *
 * Imports nothing: next.config.ts reads the policy below.
 */

export const LIVE_WALLPAPERS = ["aurora", "deep-sea", "rain", "fireflies", "nebula", "snowfall", "lake", "city", "lava", "solar-system"] as const;

export const OWN_LIVE_WALLPAPERS_ROUTE = "/setup-api/live-wallpapers";
/** A new one is refused at this many; none is ever deleted to make room. */
export const MAX_OWN_LIVE_WALLPAPERS = 12;

export interface OwnLiveWallpaper {
  id: string;
  /** The owner's own description of it. */
  name: string;
}

/** Scripts and nothing else: an opaque origin, no pop-ups, no forms, no dialogs. */
export const LIVE_WALLPAPER_SANDBOX = "allow-scripts";

/**
 * The policy of a page the AI wrote: its own inline script and style, the
 * worker it draws in, and nothing from anywhere. It is delivered by
 * next.config.ts, which adds who may frame it (see WEBAPP_DOCUMENT_CSP in
 * webapp-sandbox.ts for why a route's own header does not arrive).
 */
export const OWN_LIVE_WALLPAPER_CSP = [
  "default-src 'none'",
  "script-src 'unsafe-inline'",
  "style-src 'unsafe-inline'",
  "worker-src blob:",
  "base-uri 'none'",
  "form-action 'none'",
  `sandbox ${LIVE_WALLPAPER_SANDBOX}`,
].join("; ");

/** The page of a stored choice, or null for Off and for anything that is no live wallpaper. */
export function liveWallpaperUrl(choice: string | null): string | null {
  const shipped = LIVE_WALLPAPERS.find((id) => choice === `live:${id}`);
  if (shipped) return `/live-wallpapers/${shipped}.html`;
  const own = /^own:([a-z0-9]{1,64})$/.exec(choice ?? "");
  return own ? `${OWN_LIVE_WALLPAPERS_ROUTE}?id=${own[1]}` : null;
}
