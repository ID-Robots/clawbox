import { randomBytes } from "crypto";
import fsp from "fs/promises";
import { builtinWallpapers, paintedWallpaperOpacity, renderedWallpaperId } from "@/lib/builtin-wallpapers";
import { CONFIG_ROOT, DATA_DIR, get, getAll, set, setMany } from "@/lib/config-store";
import { customWallpaperIndex } from "@/lib/custom-wallpapers";
import { getActiveHarnessSource } from "@/lib/harness";
import { LIVE_WALLPAPERS, liveWallpaperUrl } from "@/lib/live-wallpapers";
import { SESSION_SECONDS_KEY, sessionSecondsFrom, type LoginScreenSettings, type LoginWallpaper } from "@/lib/login-screen";
import { ownLiveWallpaperPage } from "@/lib/own-live-wallpaper-page";
import { ownDrawing } from "@/lib/own-live-wallpapers";
import { WALLPAPER_FITS } from "@/lib/preference-schema";
import path from "@/lib/runtime-path";
import { createSerialLock } from "@/lib/serial-lock";

/**
 * The wallpaper on the sign-in screen (TASK-4249). SERVER ONLY.
 *
 * The sign-in screen is for anybody who can reach the box, so everything here
 * is decided from the box's own settings: which one is chosen (`pref:wp_*`, the
 * desktop's) and whether the owner wants it shown there (`login_wallpaper`).
 * No request names a file, an id or a folder.
 *
 * An uploaded picture is in the browser it was uploaded in and nowhere else, so
 * the owner's Settings sends the box a copy while the checkbox is on. The copy
 * goes when the checkbox does.
 */
const ON_KEY = "login_wallpaper";
/** The `custom-<n>` the copy was made of: it is shown only while that one is the chosen one. */
const PICTURE_KEY = "login_wallpaper_picture";
const PICTURE_FILE = path.join(DATA_DIR, "login-wallpaper.webp");
/** The longer side of the copy. */
const PICTURE_SIDE = 2560;

const IMAGE_TYPES: Record<string, string> = { ".jpeg": "image/jpeg", ".webp": "image/webp" };
const withLock = createSerialLock();

interface Chosen extends LoginWallpaper {
  /** The file of a picture or of a live one that ships with ClawBox. */
  file?: string;
  /** The page around a drawing the owner's AI wrote. */
  page?: string;
}

/** What the sign-in screen shows now, or null: the checkbox is off, or what is chosen is not there. */
async function chosen(): Promise<Chosen | null> {
  const store = await getAll();
  if (store[ON_KEY] !== true) return null;

  const { active, defaulted } = await getActiveHarnessSource();
  const harness = defaulted ? null : active;
  const text = (key: string) => (typeof store[key] === "string" ? (store[key] as string) : null);
  const saved = text("pref:wp_id");
  const upload = saved !== null && customWallpaperIndex(saved) !== null;
  const id = upload ? saved : renderedWallpaperId(saved, harness, null);
  const strength = Number.parseInt(String(store["pref:wp_opacity"]), 10);
  const color = text("pref:wp_bg_color") ?? "";
  const look = {
    fit: WALLPAPER_FITS.find((one) => one === store["pref:wp_fit"]) ?? "fill",
    opacity: Math.min(100, Math.max(0, paintedWallpaperOpacity(Number.isFinite(strength) ? strength : null, id, builtinWallpapers(harness)))),
    color: /^#[0-9a-f]{3,8}$/i.test(color) ? color : "#000000",
  };

  const live = text("pref:wp_live");
  if (liveWallpaperUrl(live)) {
    const shipped = LIVE_WALLPAPERS.find((one) => live === `live:${one}`);
    if (shipped) return { ...look, kind: "live", file: path.join(CONFIG_ROOT, "public", "live-wallpapers", `${shipped}.html`) };
    const drawing = await ownDrawing(live!.slice("own:".length));
    return drawing === null ? null : { ...look, kind: "live", page: ownLiveWallpaperPage(drawing) };
  }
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
  const wallpaper = (await get(ON_KEY)) === true;
  const picture = await get(PICTURE_KEY);
  return {
    seconds: sessionSecondsFrom(await get(SESSION_SECONDS_KEY)),
    wallpaper,
    picture: typeof picture === "string" ? picture : null,
    missing: wallpaper && (await loginWallpaper()) === null,
  };
}

/** The checkbox. Off also takes the copy of an uploaded picture off the box. */
export function showLoginWallpaper(on: boolean): Promise<void> {
  return withLock(async () => {
    if (on) return set(ON_KEY, true);
    await setMany({ [ON_KEY]: undefined, [PICTURE_KEY]: undefined });
    await fsp.rm(PICTURE_FILE, { force: true });
  });
}

/** Keeps the box's copy of an uploaded picture. False: the checkbox is off, or it is no picture. */
export function keepLoginPicture(id: string, picture: string): Promise<boolean> {
  return withLock(async () => {
    const data = /^data:image\/(?:webp|png|jpeg);base64,([A-Za-z0-9+/=]+)$/.exec(picture)?.[1];
    if (!data || customWallpaperIndex(id) === null || (await get(ON_KEY)) !== true) return false;
    const { default: sharp } = await import("sharp");
    // Decoded and drawn anew: a picture whatever was sent, and without what a camera writes into one (place, time).
    const copy = await sharp(Buffer.from(data, "base64"), { limitInputPixels: 50_000_000 })
      .resize(PICTURE_SIDE, PICTURE_SIDE, { fit: "inside", withoutEnlargement: true }).webp({ quality: 82 }).toBuffer().catch(() => null);
    if (!copy) return false;
    const tmp = `${PICTURE_FILE}.${randomBytes(6).toString("hex")}.tmp`;
    try {
      await fsp.writeFile(tmp, copy, { mode: 0o600 });
      // The copy on the box is never another picture than the one it is said to be, also when a save fails halfway.
      await set(PICTURE_KEY, undefined);
      await fsp.rename(tmp, PICTURE_FILE);
    } finally {
      await fsp.rm(tmp, { force: true });
    }
    await set(PICTURE_KEY, id);
    return true;
  });
}
