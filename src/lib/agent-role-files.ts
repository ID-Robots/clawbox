/**
 * What an uninstall keeps of an agent role (TASK-3711): the files the role or
 * the owner made in the role's folder (a ledger, a tracker, notes, briefs), and
 * the templates one of them changed. SERVER ONLY, shared by both runtimes.
 *
 *   * They go to `Documents/Agent roles/<role name> <date>` in the owner's home
 *     (`KEPT_ROLE_FILES_DIR`), which the Files app shows; a name that is taken
 *     gets " (2)", so nothing is ever overwritten. No own files, no folder.
 *     Asked again on the same day, the folder it made is used: what is missing
 *     there is added, a file changed since beside the one that is there.
 *   * Not kept: a file that still is what the install wrote (`installed`), what
 *     the runtime keeps for itself (`skip`), credentials ({@link holdsSecret}),
 *     and links — a link is neither followed nor kept, nor is a hard link to a
 *     file outside the role's folder: that file stays where it is. A file that
 *     is taken for one, by its name, its folder's or what is written in it, may
 *     be work of the owner's, and so may one that lies among the runtime's
 *     sign-ins (`signIns`): it is named first ({@link RoleFilesToConfirmError}),
 *     and the uninstall goes on only once exactly those were confirmed.
 *   * Nothing of the role or the owner is removed here. A complete, verified
 *     copy is made first, in a new hidden folder beside the final one, and gets
 *     its final name in one rename; only then may the caller remove the role.
 *     So a failure, or a crash at any point, leaves every original, and the
 *     uninstall can be asked again: each folder's name is noted by the caller
 *     when it is made, and only a noted hidden one is ever cleared away.
 */

import { promises as fsp, constants } from "fs";
import { createHash } from "crypto";
import path from "@/lib/runtime-path";
import { KEPT_ROLE_FILES_DIR } from "@/lib/agent-roles";
import { holdsSecret } from "@/lib/agent-role-secrets";
import { canonicalPath, filesBrowseRoot, isInside, isProtectedFilePath } from "@/lib/file-guard";

/** The role's files could not be put aside: none of them was removed, and the uninstall can be asked again. */
export class RoleFilesNotKeptError extends Error {
  constructor(cause: unknown) {
    super(`The role's files could not be kept: ${cause instanceof Error ? cause.message : String(cause)}`);
    this.name = "RoleFilesNotKeptError";
  }
}

/** These files, by their path in the role's folder, would be deleted because they are taken for credentials, and are not exactly those confirmed (none, when all that were are gone): nothing was removed. */
export class RoleFilesToConfirmError extends Error {
  constructor(readonly files: string[]) {
    super(`${files.length} file(s) would be deleted because they seem to hold a credential, and that was not confirmed`);
    this.name = "RoleFilesToConfirmError";
  }
}

const codeOf = (err: unknown) => (err as NodeJS.ErrnoException)?.code ?? "";

/** The sha256 of a regular file; never of what a link points at. */
export async function fileHash(file: string): Promise<string> {
  const handle = await fsp.open(file, constants.O_RDONLY | constants.O_NOFOLLOW);
  try {
    const hash = createHash("sha256");
    for await (const chunk of handle.createReadStream({ autoClose: false })) hash.update(chunk as Buffer);
    return hash.digest("hex");
  } finally {
    await handle.close();
  }
}

/**
 * Before an install writes `file` anew: a text that is not what the last one
 * wrote (`installed`) is the owner's or the role's by now, and stays beside it.
 */
export async function setAsideChanged(file: string, installed: string | undefined): Promise<void> {
  const now = await fileHash(file).catch((err: unknown) => {
    if (codeOf(err) === "ENOENT" || codeOf(err) === "ELOOP") return null;
    throw err;
  });
  if (now === null || now === installed) return;
  const { dir, name, ext } = path.parse(file);
  for (let n = 1; ; n += 1) {
    const to = path.join(dir, `${name} (before update${n === 1 ? "" : ` ${n}`})${ext}`);
    try {
      return await fsp.copyFile(file, to, constants.COPYFILE_EXCL);
    } catch (err) {
      if (codeOf(err) !== "EEXIST") throw err;
      if (await sameFile(file, to)) return;
    }
  }
}

export interface RoleFiles {
  id: string;
  /** The role's display name: the folder is named after it. */
  name: string;
  /** The role's folder: its workspace (OpenClaw) or profile (Hermes). */
  home: string;
  /** The files the install wrote, by their path in `home`, with their sha256 then. */
  installed: Readonly<Record<string, string>>;
  /** Is this file or `folder` in `home` the runtime's own (a folder: with all it holds)? */
  skip: (rel: string, folder: boolean) => boolean | Promise<boolean>;
  /** Is this path in a folder the runtime keeps sign-ins, sessions or a browser's profile in? Nothing there is kept: what is not its own is named first. */
  signIns?: (rel: string) => boolean;
  /** The other folders the uninstall removes: a file linked into both is the role's. */
  alsoRemoved?: readonly string[];
  /** The files the owner confirmed are deleted, as {@link RoleFilesToConfirmError} named them. */
  confirmed?: readonly string[];
  /** The folder last noted, by name: the one that was made, or a hidden one an uninstall was cut short in. */
  kept?: string;
  /** Notes the name of a folder made here. */
  note: (kept: string) => Promise<void>;
}

/** The names each file with more than one has in the folders that are removed, by inode. */
async function namesByInode(dirs: readonly string[]): Promise<Map<string, string[]>> {
  const names = new Map<string, string[]>();
  for (const dir of dirs) {
    const entries = await fsp.readdir(dir, { recursive: true, withFileTypes: true }).catch((err: unknown) => {
      if (codeOf(err) === "ENOENT") return [];
      throw err;
    });
    for (const entry of entries) {
      if (!entry.isFile()) continue;
      const file = path.join(entry.parentPath, entry.name);
      const { dev, ino, nlink } = await fsp.lstat(file);
      if (nlink > 1) names.set(`${dev}:${ino}`, [...(names.get(`${dev}:${ino}`) ?? []), file]);
    }
  }
  return names;
}

/** The files to keep, and those to name because they are taken for credentials, as paths in `home`. A folder that cannot be read throws: its files would read as none. */
async function filesToKeep(files: RoleFiles): Promise<{ own: string[]; named: string[] }> {
  const own: string[] = [];
  const named: string[] = [];
  let linked: Map<string, string[]> | null = null;
  const walk = async (dir: string): Promise<void> => {
    for (const entry of await fsp.readdir(path.join(files.home, dir), { withFileTypes: true })) {
      const rel = dir ? `${dir}/${entry.name}` : entry.name;
      if ((!entry.isDirectory() && !entry.isFile()) || (await files.skip(rel, entry.isDirectory()))) continue;
      if (entry.isDirectory()) {
        // Swapped for a link since it was listed, it would lead out of the role's folder.
        if (!(await fsp.lstat(path.join(files.home, rel))).isDirectory()) throw new Error(`${rel} is not a folder any more`);
        await walk(rel);
        continue;
      }
      const file = path.join(files.home, rel);
      if (files.installed[rel] !== undefined && files.installed[rel] === (await fileHash(file))) continue;
      let secret = files.signIns?.(rel) || (await holdsSecret(files.home, rel));
      const { dev, ino, nlink } = await fsp.lstat(file);
      if (nlink > 1) {
        const removed = [files.home, ...(files.alsoRemoved ?? [])];
        linked ??= await namesByInode(removed);
        const names = linked.get(`${dev}:${ino}`) ?? [];
        // It has a name outside the role's folders: it stays there.
        if (names.length < nlink) continue;
        for (const name of secret ? [] : names) {
          const dir = removed.find((folder) => isInside(name, folder))!;
          const at = path.relative(dir, name);
          secret ||= (dir === files.home && files.signIns?.(at)) || (await holdsSecret(dir, at));
        }
      }
      (secret ? named : own).push(rel);
    }
  };
  const home = await fsp.lstat(files.home).catch((err: unknown) => {
    if (codeOf(err) === "ENOENT" || codeOf(err) === "ENOTDIR") return null;
    throw err;
  });
  if (home?.isDirectory()) await walk("");
  return { own, named: named.sort() };
}

async function sameFile(a: string, b: string): Promise<boolean> {
  const [left, right] = await Promise.all([fsp.lstat(a), fsp.lstat(b).catch(() => null)]);
  if (!left.isFile() || !right?.isFile()) return false;
  return left.size === right.size && (await fileHash(a)) === (await fileHash(b));
}

/** `from`'s bytes at `to` too, on disk, verified and with their date. A copy, never a second link: what is kept is the owner's alone. */
async function place(from: string, to: string): Promise<void> {
  const { atime, mtime } = await fsp.lstat(from);
  await fsp.copyFile(from, to, constants.COPYFILE_EXCL | constants.COPYFILE_FICLONE);
  const handle = await fsp.open(to, "r");
  await handle.sync().finally(() => handle.close());
  if (!(await sameFile(from, to))) throw new Error(`${path.basename(from)} did not arrive whole`);
  await fsp.utimes(to, atime, mtime).catch(() => undefined);
}

/** `rel` with " (n)" before its ending; itself for 1. */
function numbered(rel: string, n: number): string {
  if (n === 1) return rel;
  const { dir, name, ext } = path.parse(rel);
  return path.join(dir, `${name} (${n})${ext}`);
}

/**
 * Where `rel` of `home` is in `folder`, or may be put: under its own name, or
 * — where another file has that — under the first free number. Never over one.
 */
async function placeFor(home: string, folder: string, rel: string): Promise<{ to: string; there: boolean }> {
  for (let n = 1; ; n += 1) {
    const to = path.join(folder, numbered(rel, n));
    const taken = await fsp.lstat(to).catch((err: unknown) => {
      if (codeOf(err) === "ENOENT") return null;
      throw err;
    });
    if (!taken) return { to, there: false };
    if (await sameFile(path.join(home, rel), to)) return { to, there: true };
  }
}

function dayOf(date: Date): string {
  const two = (n: number) => String(n).padStart(2, "0");
  return `${date.getFullYear()}-${two(date.getMonth() + 1)}-${two(date.getDate())}`;
}

/** Does the Files app show what is put at `root`? Not when a link leads out of the home, or into a protected folder. */
function isShown(root: string): boolean {
  const [real, home] = [canonicalPath(root), canonicalPath(filesBrowseRoot())];
  return real !== null && home !== null && isInside(real, home) && !isProtectedFilePath(root);
}

/**
 * Put the role's own files into their folder and answer its path in the Files
 * app, or undefined when there is nothing to keep.
 * Throws {@link RoleFilesToConfirmError} before anything is made, and
 * {@link RoleFilesNotKeptError}; the originals are never touched, and
 * nothing is made or removed where the Files app does not show it.
 */
export async function keepRoleFiles(files: RoleFiles): Promise<string | undefined> {
  const root = path.join(filesBrowseRoot(), KEPT_ROLE_FILES_DIR);
  const shown = (name: string) => `${KEPT_ROLE_FILES_DIR}/${name}`;
  const partial = `.${files.id}.partial-`;
  const shownThere = isShown(root);
  const noted = shownThere && files.kept && path.basename(files.kept) === files.kept ? files.kept : null;
  let staging: string | null = null;
  let madeRoot: string | undefined;
  try {
    // What an uninstall that was cut off left half-made: it noted it, so it is not the owner's.
    if (noted?.startsWith(partial)) await fsp.rm(path.join(root, noted), { recursive: true, force: true });
    const { own, named } = await filesToKeep(files);
    const confirmed = new Set(files.confirmed);
    if (confirmed.size !== named.length || !named.every((rel) => confirmed.has(rel))) throw new RoleFilesToConfirmError(named);
    if (named.length > 0) {
      console.log(`[agent-roles] not kept, as the owner confirmed: ${named.map((rel) => JSON.stringify(rel)).join(", ")} of ${files.id}`);
    }
    const today = dayOf(new Date());
    let into = noted && !noted.startsWith(partial) && (await fsp.lstat(path.join(root, noted)).catch(() => null))?.isDirectory() ? noted : null;
    // A folder in it that is a link by now leads elsewhere: everything goes into a new one.
    const within = into && path.join(root, into);
    if (within && own.some((rel) => canonicalPath(path.dirname(path.join(within, rel))) !== path.join(canonicalPath(within) ?? "", path.dirname(rel)))) into = null;
    let missing = own;
    if (into) {
      missing = [];
      for (const rel of own) if (!(await placeFor(files.home, path.join(root, into), rel)).there) missing.push(rel);
      if (missing.length === 0) return shown(into);
      // One of another day is left as it is.
      if (!into.includes(today)) [into, missing] = [null, own];
    }
    if (own.length === 0) return undefined;
    if (!shownThere) throw new Error(`${KEPT_ROLE_FILES_DIR} is not a folder the Files app shows`);
    madeRoot = await fsp.mkdir(root, { recursive: true });
    staging = await fsp.mkdtemp(path.join(root, partial));
    if (!into) await files.note(path.basename(staging));
    for (const rel of missing) {
      const to = path.join(staging, rel);
      await fsp.mkdir(path.dirname(to), { recursive: true, mode: 0o700 });
      await place(path.join(files.home, rel), to);
    }
    if (into) {
      for (const rel of missing) {
        const { to } = await placeFor(files.home, path.join(root, into), rel);
        await fsp.mkdir(path.dirname(to), { recursive: true, mode: 0o700 });
        await fsp.rename(path.join(staging, rel), to);
      }
      return shown(into);
    }
    const base = `${files.name.replace(/[/\\:*?"<>|\p{Cc}]/gu, " ").replace(/^[\s.]+|\s+$/g, "") || files.id} ${today}`;
    let name = base;
    for (let n = 2; await fsp.lstat(path.join(root, name)).then(() => true, () => false); n += 1) name = `${base} (${n})`;
    await files.note(name);
    await fsp.rename(staging, path.join(root, name));
    staging = null;
    console.log(`[agent-roles] kept ${own.length} file(s) of ${files.id} in ${shown(name)}`);
    return shown(name);
  } catch (err) {
    throw err instanceof RoleFilesToConfirmError ? err : new RoleFilesNotKeptError(err);
  } finally {
    if (staging) await fsp.rm(staging, { recursive: true, force: true }).catch(() => undefined);
    // Only an empty one made here goes: a failure leaves no folder behind.
    if (madeRoot) await fsp.rmdir(root).catch(() => undefined);
  }
}
