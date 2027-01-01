import { randomBytes } from "crypto";
import fsp from "fs/promises";
import { builtinWallpapers, paintedWallpaperOpacity, renderedWallpaperId } from "@/lib/builtin-wallpapers";
import { CONFIG_ROOT, DATA_DIR, get, getAll, set, setMany } from "@/lib/config-store";
import { customWallpaperIndex } from "@/lib/custom-wallpapers";
import { getActiveHarnessSource } from "@/lib/harness";
import { LIVE_WALLPAPERS, liveWallpaperUrl } from "@/lib/live-wallpapers";
import { LOGIN_WALLPAPER_KEY, SESSION_SECONDS_KEY, sessionSecondsFrom, type LoginScreenSettings, type LoginWallpaper } from "@/lib/login-screen";
import { ownLiveWallpaperPage } from "@/lib/own-live-wallpaper-page";
import { ownDrawing } from "@/lib/own-live-wallpapers";
import { validatePreference, WALLPAPER_FITS } from "@/lib/preference-schema";
import path from "@/lib/runtime-path";
import { createSerialLock } from "@/lib/serial-lock";

/**
 * The wallpaper on the sign-in screen (TASK-4249). SERVER ONLY.
 *
 * The sign-in screen is for anybody who can reach the box, so everything here
 * is decided from what the box has saved, and no request names a file, an id or
 * a folder.
 *
 * What is saved is the OWNER's choice, apart from the desktop's: everybody on a
 * box shares one desktop wallpaper and may change it, but what strangers see is
 * the owner's to say. Ticking keeps the wallpaper the owner had before them on
 * the page, which somebody else may have changed on the box since, and the
 * owner's own later changes follow (`followOwnersWallpaper`); nobody else's do.
 *
 * An uploaded picture is in the browser it was uploaded in and nowhere else, so
 * the owner's Settings sends the box a copy while the checkbox is on. The copy
 * goes when the checkbox does.
 */

/** The desktop's wallpaper settings, which the owner's choice is made of. Kept under {@link LOGIN_WALLPAPER_KEY} while it is on. */
const LOOK_KEYS = ["wp_id", "wp_live", "wp_fit", "wp_opacity", "wp_bg_color"] as const;
type Look = Partial<Record<(typeof LOOK_KEYS)[number], unknown>>;
/** The `custom-<n>` the copy was made of: it is shown only while that one is the chosen one. */
const PICTURE_KEY = "login_wallpaper_picture";
/** What its browser calls the picture the copy was made of (`printOf`, settings/LoginScreen.tsx): its number there says nothing in another one. In no answer. */
const PRINT_KEY = "login_wallpaper_print";
const PICTURE_FILE = path.join(DATA_DIR, "login-wallpaper.webp");
/** The longer side of the copy. */
const PICTURE_SIDE = 2560;

const IMAGE_TYPES: Record<string, string> = { ".jpeg": "image/jpeg", ".webp": "image/webp" };
const withLock = createSerialLock();

/** {@link LoginScreenSettings.count}. From the clock, so what was answered before a restart is too old after it. */
let count = Date.now();
/** What it was at the last tick or untick, and since then at the removal of each picture (`printOf`). */
let ticked = count;
const removed = new Map<string, number>();

/** The owner's choice, or null: the checkbox is off. */
const lookOf = (saved: unknown): Look | null => (saved !== null && typeof saved === "object" && !Array.isArray(saved) ? saved : null);

interface Chosen extends LoginWallpaper {
  /** The file of a picture or of a live one that ships with ClawBox. */
  file?: string;
  /** The page around a drawing the owner's AI wrote. */
  page?: string;
}

/** What the sign-in screen shows now, or null: the checkbox is off, or what is chosen is not there. */
async function chosen(): Promise<Chosen | null> {
  const store = await getAll();
  const owners = lookOf(store[LOGIN_WALLPAPER_KEY]);
  if (!owners) return null;

  const { active, defaulted } = await getActiveHarnessSource();
  const harness = defaulted ? null : active;
  const text = (key: keyof Look) => (typeof owners[key] === "string" ? owners[key] : null);
  const saved = text("wp_id");
  const upload = saved !== null && customWallpaperIndex(saved) !== null;
  const id = upload ? saved : renderedWallpaperId(saved, harness, null);
  const strength = Number.parseInt(String(owners.wp_opacity), 10);
  const color = text("wp_bg_color") ?? "";
  const look = {
    fit: WALLPAPER_FITS.find((one) => one === owners.wp_fit) ?? "fill",
    opacity: Math.min(100, Math.max(0, paintedWallpaperOpacity(Number.isFinite(strength) ? strength : null, id, builtinWallpapers(harness)))),
    color: /^#[0-9a-f]{3,8}$/i.test(color) ? color : "#000000",
  };

  const live = text("wp_live");
  if (liveWallpaperUrl(live)) {
    const shipped = LIVE_WALLPAPERS.find((one) => live === `live:${one}`);
    if (shipped) return { ...look, kind: "live", file: path.join(CONFIG_ROOT, "public", "live-wallpapers", `${shipped}.html`) };
    const drawing = await ownDrawing(live!.slice("own:".length));
    // Deleted: the picture under it, as on the desktop.
    if (drawing !== null) return { ...look, kind: "live", page: ownLiveWallpaperPage(drawing) };
  }
  // The one that was chosen was removed: nothing, until the owner picks another.
  if (owners.wp_id === null) return null;
  if (upload) return store[PICTURE_KEY] === id ? { ...look, kind: "picture", file: PICTURE_FILE } : null;
  const image = builtinWallpapers(harness).find((one) => one.id === id)?.image;
  return image ? { ...look, kind: "picture", file: path.join(CONFIG_ROOT, "public", path.basename(image)) } : { ...look, kind: "stars" };
}

/** How the sign-in screen draws it, or null for the screen as it always was. */
export async function loginWallpaper(): Promise<LoginWallpaper | null> {
  const one = await chosen();
  if (!one) return null;
  if (one.file && !(await fsp.access(one.file).then(() => true, () => false))) return null;
  return { kind: one.kind, fit: one.fit, opacity: one.opacity, color: one.color };
}

/** The one file the sign-in screen may have, or null. */
export async function loginWallpaperFile(): Promise<{ body: Uint8Array<ArrayBuffer> | string; type: string } | null> {
  const one = await chosen();
  if (one?.page !== undefined) return { body: one.page, type: "text/html; charset=utf-8" };
  if (!one?.file) return null;
  const bytes = await fsp.readFile(one.file).catch(() => null);
  return bytes && { body: new Uint8Array(bytes), type: one.kind === "live" ? "text/html; charset=utf-8" : IMAGE_TYPES[path.extname(one.file)] ?? "application/octet-stream" };
}

export async function loginScreenSettings(): Promise<LoginScreenSettings> {
  // Before the rest is read: what changes meanwhile is newer than this answer.
  const now = count;
  const owners = lookOf(await get(LOGIN_WALLPAPER_KEY));
  const picture = await get(PICTURE_KEY);
  return {
    seconds: sessionSecondsFrom(await get(SESSION_SECONDS_KEY)),
    wallpaper: owners !== null,
    chosen: typeof owners?.wp_id === "string" ? owners.wp_id : null,
    picture: typeof picture === "string" ? picture : null,
    count: now,
    missing: owners !== null && (await loginWallpaper()) === null,
  };
}

/**
 * What the page that was ticked showed, or null when it does not say or it is
 * none. Never filled in from the box: the owner has not seen what that has.
 */
export function seenWallpaper(sent: unknown): Look | null {
  const seen = lookOf(sent);
  if (typeof seen?.wp_id !== "string") return null;
  const look = Object.fromEntries(LOOK_KEYS.flatMap((key) => (seen[key] === undefined ? [] : [[key, seen[key]]])));
  return Object.entries(look).every(([key, value]) => validatePreference(key, value).ok) ? look : null;
}

/** The checkbox. On with the wallpaper the owner saw (`seenWallpaper`), null is off, which also takes the copy of an uploaded picture off the box. */
export function showLoginWallpaper(look: Look | null): Promise<void> {
  return withLock(async () => {
    ticked = ++count;
    removed.clear();
    await set(LOGIN_WALLPAPER_KEY, look ?? undefined);
    // Also the one under the same number, which may be another browser's: the one that was ticked sends its own.
    await dropCopy();
  });
}

/**
 * The owner changed the desktop's wallpaper: the sign-in screen follows while
 * the checkbox is on. `written`, what was chosen, is by the store's `pref:`
 * names (the preferences route tells it from what is only written back). The copy of an
 * uploaded picture goes when another one is chosen, so that it is not shown
 * again when a later upload gets its number.
 */
export function followOwnersWallpaper(written: Record<string, unknown>): Promise<void> {
  return withLock(async () => {
    const owners = lookOf(await get(LOGIN_WALLPAPER_KEY));
    if (!owners) return;
    const look: Look = { ...owners, ...Object.fromEntries(LOOK_KEYS.flatMap((key) => (`pref:${key}` in written ? [[key, written[`pref:${key}`]]] : []))) };
    await set(LOGIN_WALLPAPER_KEY, look);
    if ("pref:wp_id" in written && look.wp_id !== (await get(PICTURE_KEY))) await dropCopy();
  });
}

async function dropCopy(): Promise<void> {
  await setMany({ [PICTURE_KEY]: undefined, [PRINT_KEY]: undefined });
  await fsp.rm(PICTURE_FILE, { force: true });
}

/** A picture that was sent before the last tick or untick, or before it was removed in another window: the owner has decided since. */
const tooLate = (seen: number, print?: string) => seen < ticked || seen < (removed.get(print ?? "") ?? 0);

/** The owner is about to send another picture under this number, so the one the box has is no longer the chosen one. */
export function dropLoginPicture(id: string, print: string | undefined, seen: number): Promise<void> {
  return withLock(async () => {
    if (!tooLate(seen, print) && (await get(PICTURE_KEY)) === id) await dropCopy();
  });
}

/**
 * The owner removed an uploaded picture, in any browser. When it is the one the
 * copy was made of, the copy goes and the choice of it is forgotten; any other
 * changes nothing, whatever number either has by now. The same picture uploaded
 * twice is one picture here, and goes with either. A copy that does not say
 * what it was made of goes too, and one still on its way is not kept.
 */
export function removeLoginPicture(print: string): Promise<void> {
  return withLock(async () => {
    removed.set(print, ++count);
    const owners = lookOf(await get(LOGIN_WALLPAPER_KEY));
    const copied = await get(PICTURE_KEY);
    if (!owners || !copied || ((await get(PRINT_KEY)) ?? print) !== print) return;
    await dropCopy();
    // None, rather than a number the next picture in the list has now.
    if (owners.wp_id === copied) await set(LOGIN_WALLPAPER_KEY, { ...owners, wp_id: null });
  });
}

/** Keeps the box's copy of an uploaded picture, unless it comes too late, which is no fault. False: the checkbox is off, or it is no picture. */
export function keepLoginPicture(id: string, picture: string, print: string | undefined, seen: number): Promise<boolean> {
  return withLock(async () => {
    if (tooLate(seen, print)) return true;
    const data = /^data:image\/(?:webp|png|jpeg);base64,([A-Za-z0-9+/=]+)$/.exec(picture)?.[1];
    if (customWallpaperIndex(id) === null || !lookOf(await get(LOGIN_WALLPAPER_KEY))) return false;
    // Whatever becomes of the new one, the one before it is no longer chosen.
    await dropCopy();
    if (!data) return false;
    const { default: sharp } = await import("sharp");
    // Decoded and drawn anew: a picture whatever was sent, and without what a camera writes into one (place, time).
    const copy = await sharp(Buffer.from(data, "base64"), { limitInputPixels: 50_000_000 })
      .resize(PICTURE_SIDE, PICTURE_SIDE, { fit: "inside", withoutEnlargement: true }).webp({ quality: 82 }).toBuffer().catch(() => null);
    if (!copy) return false;
    const tmp = `${PICTURE_FILE}.${randomBytes(6).toString("hex")}.tmp`;
    try {
      await fsp.writeFile(tmp, copy, { mode: 0o600 });
      await fsp.rename(tmp, PICTURE_FILE);
    } finally {
      await fsp.rm(tmp, { force: true });
    }
    await setMany({ [PICTURE_KEY]: id, [PRINT_KEY]: print });
    return true;
  });
}
