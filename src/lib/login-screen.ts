/**
 * What the owner decides about the sign-in screen (TASK-4249), for the server
 * and the browser alike: how long a new sign-in lasts, and whether the
 * wallpaper is shown there too. The server's half is login-wallpaper.ts.
 */

/** How long a sign-in may last, in seconds: 20 minutes, 6, 12 and 24 hours. */
export const SESSION_SECONDS = [1200, 21600, 43200, 86400] as const;
export type SessionSeconds = (typeof SESSION_SECONDS)[number];
export const DEFAULT_SESSION_SECONDS: SessionSeconds = 43200;

/** Where the time is kept in the box's config. Not a `pref:` name, so the preferences route never writes it. */
export const SESSION_SECONDS_KEY = "login_session_seconds";

/** Where the owner's choice of wallpaper is kept while the checkbox is on (login-wallpaper.ts). No `pref:` name either. */
export const LOGIN_WALLPAPER_KEY = "login_wallpaper";

export const isSessionSeconds = (value: unknown): value is SessionSeconds => SESSION_SECONDS.some((one) => one === value);

/** The saved time; 12 hours when nothing is saved or what is saved is none of the four. */
export function sessionSecondsFrom(saved: unknown): SessionSeconds {
  return isSessionSeconds(saved) ? saved : DEFAULT_SESSION_SECONDS;
}

/**
 * The wallpaper as the page the owner ticks the checkbox on shows it, sent with
 * the tick. By the desktop's preference names; `wp_live` only from a page that
 * shows the live ones, `wp_opacity` only when a strength was ever set.
 */
export interface SeenWallpaper {
  wp_id: string;
  wp_fit: string;
  wp_opacity?: number;
  wp_bg_color: string;
  wp_live?: string;
}

/** The owner's two settings (GET and PUT /setup-api/login-screen). */
export interface LoginScreenSettings {
  seconds: SessionSeconds;
  /** The wallpaper is shown on the sign-in screen too. */
  wallpaper: boolean;
  /** The picture the owner has chosen for it, which may be another one than the desktop's: everybody here may change that. */
  chosen: string | null;
  /** Which uploaded picture (`custom-<n>`) the box has a copy of. */
  picture: string | null;
  /** Goes up with every tick, untick and removed picture. A picture is sent with the one its page was answered, so one that comes too late is known. */
  count: number;
  /** The checkbox is on, but the box has nothing it could show. */
  missing: boolean;
}

/** What the sign-in screen is told (GET /login-api/wallpaper): how to draw it, and never which one it is. */
export interface LoginWallpaper {
  /** `stars` is drawn by the page itself; the other two are the one file at {@link LOGIN_WALLPAPER_FILE}. */
  kind: "stars" | "picture" | "live";
  fit: "fill" | "fit" | "center";
  opacity: number;
  color: string;
}

export const LOGIN_WALLPAPER_FILE = "/login-api/wallpaper/file";
