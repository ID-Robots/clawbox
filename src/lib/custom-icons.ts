import { randomUUID } from "crypto";
import fsp from "fs/promises";
import path from "@/lib/runtime-path";
import { DATA_DIR, get as configGet } from "@/lib/config-store";
import { apps } from "@/lib/desktop-apps";
import { safeAppId } from "@/lib/webapp-icon";

/**
 * The pictures the owner had drawn for a desktop icon ("Change icon"). SERVER
 * ONLY.
 *
 * Apart from `data/icons` on purpose: that folder holds the ORIGINALS, which
 * nothing overwrites (src/lib/webapp-icon.ts), so restoring one is deleting
 * the file here, and an automatic icon or a store download cannot touch it.
 *
 * A file is named by the id the DESKTOP gives the app: `settings` for a
 * built-in, `installed-settings` for an installed app of that name, so the two
 * never share a picture.
 */
const CUSTOM_ICONS_DIR = path.join(DATA_DIR, "custom-icons");

const INSTALLED_PREFIX = "installed-";

export function customIconPath(id: string): string {
  const safe = safeAppId(id, Number.POSITIVE_INFINITY);
  if (!safe) throw new Error("Not an app id");
  return path.join(CUSTOM_ICONS_DIR, `${safe}.png`);
}

/** The desktop id, rebuilt, when it names a built-in or an app installed right now; else null. */
export async function knownDesktopAppId(value: unknown): Promise<string | null> {
  // No length bound: the lists below decide, and an app installed before ids had one still counts.
  const id = safeAppId(value, Number.POSITIVE_INFINITY);
  if (!id) return null;
  if (!id.startsWith(INSTALLED_PREFIX)) return apps.some((app) => app.id === id) ? id : null;
  const installed = await configGet("pref:installed_apps");
  return Array.isArray(installed) && installed.includes(id.slice(INSTALLED_PREFIX.length)) ? id : null;
}

/** Every custom icon, by desktop id, with the version its URL carries. */
export async function listCustomIcons(): Promise<Record<string, number>> {
  const names = await fsp.readdir(CUSTOM_ICONS_DIR).catch((): string[] => []);
  const icons = await Promise.all(names.filter((name) => name.endsWith(".png")).map(async (name) => {
    const stat = await fsp.stat(path.join(CUSTOM_ICONS_DIR, name)).catch(() => null);
    return stat ? [[name.slice(0, -".png".length), Math.floor(stat.mtimeMs)] as const] : [];
  }));
  return Object.fromEntries(icons.flat());
}

/** The bytes and the version of one file: both from one handle, so they cannot be of two pictures. */
export async function readCustomIcon(id: string) {
  const handle = await fsp.open(customIconPath(id), "r").catch(() => null);
  if (!handle) return null;
  try {
    const { mtimeMs } = await handle.stat();
    return { bytes: await handle.readFile(), version: Math.floor(mtimeMs) };
  } finally {
    await handle.close();
  }
}

/** Replaces by rename, so a write that fails leaves the icon that was there. */
export async function saveCustomIcon(id: string, bytes: Buffer): Promise<void> {
  const target = customIconPath(id);
  // Not named after the app: a long id leaves no room for more in a file name.
  const tmp = path.join(CUSTOM_ICONS_DIR, `${randomUUID()}.tmp`);
  await fsp.mkdir(CUSTOM_ICONS_DIR, { recursive: true });
  try {
    await fsp.writeFile(tmp, bytes);
    await fsp.rename(tmp, target);
  } finally {
    await fsp.rm(tmp, { force: true }).catch(() => {});
  }
}

export async function removeCustomIcon(id: string): Promise<void> {
  await fsp.rm(customIconPath(id), { force: true });
}
