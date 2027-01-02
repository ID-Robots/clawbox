/**
 * The Store's receipt inside a ClawBox app it installed:
 * `<project>/.clawbox/store-app.json` (src/lib/store-install.ts writes it).
 *
 * Kept apart from the installer so the uninstall route can ask "did the Store
 * put a folder here?" without loading the installer's graph. The receipt is
 * the ONLY thing that makes a folder the Store's: a project the owner named
 * the same way is never removed by an uninstall.
 */
import fs from "fs";
import path from "./runtime-path";
import { CLAWBOX_APP_SOURCE } from "./store-categories";
import { safeAppId } from "./webapp-icon";

export const STORE_MARKER = path.join(".clawbox", "store-app.json");

export interface StoreMarker {
  source: typeof CLAWBOX_APP_SOURCE;
  slug: string;
  version: string;
  sha256: string;
  installedAt: string;
}

export async function readStoreMarker(directory: string): Promise<StoreMarker | null> {
  try {
    const raw = JSON.parse(await fs.promises.readFile(path.join(directory, STORE_MARKER), "utf-8")) as Partial<StoreMarker>;
    if (raw.source !== CLAWBOX_APP_SOURCE || typeof raw.slug !== "string" || typeof raw.version !== "string") return null;
    return raw as StoreMarker;
  } catch {
    return null;
  }
}

/** The owner's project folder (chosen, else the ~/Projects default); null when the config cannot be read. Loaded on demand — see the module comment. */
async function projectsRoot(): Promise<string | null> {
  try {
    const { getDefaultDirectory } = await import("./coding-agent");
    return await getDefaultDirectory();
  } catch {
    return null;
  }
}

/**
 * The project folder a Store install made for `appId`, when there is one:
 * only a folder carrying the Store's receipt for exactly this id counts.
 */
export async function storeInstalledFolder(appId: string): Promise<string | null> {
  const id = safeAppId(appId);
  const base = id ? await projectsRoot() : null;
  if (!id || !base) return null;
  const root = path.resolve(base);
  const directory = path.resolve(root, id);
  if (path.dirname(directory) !== root) return null;
  const stat = await fs.promises.lstat(directory).catch(() => null);
  if (!stat?.isDirectory()) return null;
  const marker = await readStoreMarker(directory);
  return marker?.slug === id ? directory : null;
}

/**
 * Put the project folder a Store install made away in the box's 30-day trash,
 * on the apps' own shelf, with everything the app saved in it. Null when there
 * is none; throws, with the folder untouched, when it will not move.
 */
export async function keepStoreInstalledFolder(appId: string, now = Date.now()): Promise<{ keptUntil: number } | null> {
  const directory = await storeInstalledFolder(appId);
  if (!directory) return null;
  const { appTrashDir, moveProjectToTrash, TRASH_RETENTION_MS } = await import("./coding-project-delete");
  const root = path.dirname(directory);
  await moveProjectToTrash(directory, root, now, appTrashDir(root));
  return { keptUntil: now + TRASH_RETENTION_MS };
}

/** The newest folder of `appId` an uninstall put away in `root` and still inside its 30 days, told by the Store's receipt in it. */
export async function keptStoreFolder(appId: string, root: string, now = Date.now()): Promise<{ directory: string; keptUntil: number } | null> {
  const { appTrashDir, trashEntryTime, TRASH_RETENTION_MS } = await import("./coding-project-delete");
  const shelf = appTrashDir(root);
  const kept = (await fs.promises.readdir(shelf).catch(() => [] as string[]))
    .map((name) => ({ directory: path.join(shelf, name), keptUntil: (trashEntryTime(name) ?? 0) + TRASH_RETENTION_MS }))
    .filter((entry) => entry.keptUntil > now)
    .sort((a, b) => b.keptUntil - a.keptUntil);
  for (const entry of kept) {
    if ((await readStoreMarker(entry.directory))?.slug === appId) return entry;
  }
  return null;
}
