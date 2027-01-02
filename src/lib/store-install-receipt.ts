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
import { getKnown } from "./config-store";
import { PROJECT_FOLDER_CONFIG_KEY } from "./project-folder";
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

/** Null for "nothing there"; every other error is thrown: a folder that cannot be read is not one that is absent. */
function absent(err: unknown): null {
  const code = (err as NodeJS.ErrnoException)?.code;
  if (code === "ENOENT" || code === "ENOTDIR") return null;
  throw err;
}

/** `readStoreMarker`, throwing when the receipt may be there and cannot be read. */
async function readStoreMarkerStrict(directory: string): Promise<StoreMarker | null> {
  const text = await fs.promises.readFile(path.join(directory, STORE_MARKER), "utf-8").catch(absent);
  if (text === null) return null;
  try {
    const raw = JSON.parse(text) as Partial<StoreMarker>;
    if (raw.source !== CLAWBOX_APP_SOURCE || typeof raw.slug !== "string" || typeof raw.version !== "string") return null;
    return raw as StoreMarker;
  } catch {
    return null;
  }
}

export async function readStoreMarker(directory: string): Promise<StoreMarker | null> {
  return readStoreMarkerStrict(directory).catch(() => null);
}

/** The owner's project folder (chosen, else the ~/Projects default); throws when the config cannot be read. Loaded on demand — see the module comment. */
async function projectsRoot(): Promise<string | null> {
  // An unreadable config reads as "never chosen", which would look in the wrong folder.
  if (!(await getKnown(PROJECT_FOLDER_CONFIG_KEY)).known) throw new Error("The device's settings could not be read");
  const { getDefaultDirectory } = await import("./coding-agent");
  return await getDefaultDirectory();
}

/**
 * The project folder a Store install made for `appId`, when there is one:
 * only a folder carrying the Store's receipt for exactly this id counts.
 * Throws when the box cannot tell, so an uninstall never takes the app off the
 * desktop over data it could not reach.
 */
export async function storeInstalledFolder(appId: string): Promise<string | null> {
  const id = safeAppId(appId);
  const base = id ? await projectsRoot() : null;
  if (!id || !base) return null;
  const root = path.resolve(base);
  const directory = path.resolve(root, id);
  if (path.dirname(directory) !== root) return null;
  const stat = await fs.promises.lstat(directory).catch(absent);
  if (!stat?.isDirectory()) return null;
  const marker = await readStoreMarkerStrict(directory);
  return marker?.slug === id ? directory : null;
}

/**
 * Put the project folder a Store install made away in the box's 30-day trash,
 * on the apps' own shelf, with everything the app saved in it. Null when there
 * is none; throws, with the folder untouched, when it cannot be read or will not move.
 */
export async function keepStoreInstalledFolder(appId: string, now = Date.now()): Promise<{ keptUntil: number } | null> {
  const directory = await storeInstalledFolder(appId);
  if (!directory) return null;
  const { appTrashDir, moveProjectToTrash, TRASH_RETENTION_MS } = await import("./coding-project-delete");
  const root = path.dirname(directory);
  await moveProjectToTrash(directory, root, now, appTrashDir(root));
  return { keptUntil: now + TRASH_RETENTION_MS };
}

/** The newest folder of `appId` an uninstall put away in `root` and still inside its 30 days, told by the Store's receipt in it. Throws when the trash, or a copy of this app in it, cannot be read. */
export async function keptStoreFolder(appId: string, root: string, now = Date.now()): Promise<{ directory: string; keptUntil: number } | null> {
  const { appTrashDir, trashEntryTime, TRASH_RETENTION_MS } = await import("./coding-project-delete");
  const shelf = appTrashDir(root);
  // `moveProjectToTrash`'s names: the stamp is in whole seconds, and a second
  // copy put away within one is numbered `-2`, so the number breaks the tie.
  const kept = ((await fs.promises.readdir(shelf).catch(absent)) ?? [])
    .flatMap((name) => {
      const at = trashEntryTime(name);
      const match = name.startsWith(appId) ? /^(?:-(\d+))?--/.exec(name.slice(appId.length)) : null;
      return at !== null && match ? [{ directory: path.join(shelf, name), keptUntil: at + TRASH_RETENTION_MS, nth: Number(match[1] ?? 1) }] : [];
    })
    .filter((entry) => entry.keptUntil > now)
    .sort((a, b) => b.keptUntil - a.keptUntil || b.nth - a.nth);
  for (const entry of kept) {
    if ((await readStoreMarkerStrict(entry.directory))?.slug === appId) return entry;
  }
  return null;
}
