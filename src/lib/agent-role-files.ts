/**
 * What an uninstall keeps of an agent role (TASK-3711): the files the role or
 * the owner made in the role's folder (a ledger, a tracker, notes, briefs), and
 * the templates one of them changed. SERVER ONLY, shared by both runtimes.
 *
 *   * They go to `Documents/Agent roles/<role name> <date>` in the owner's home
 *     (`KEPT_ROLE_FILES_DIR`), which the Files app shows; a name that is taken
 *     gets " (2)", so nothing is ever overwritten. No own files, no folder.
 *   * Not kept: a file that still is what the install wrote (`installed`), what
 *     the runtime keeps for itself (`skip`), credentials ({@link holdsSecret}),
 *     and links — a link is neither followed nor kept.
 *   * Nothing is removed here. A complete copy is made first, in a hidden folder
 *     beside the final one (hard links, or a verified copy across file systems),
 *     and gets its final name in one rename; only then may the caller remove
 *     the role. So a failure, or a crash at any point, leaves every original,
 *     and the uninstall can be asked again: the folder's name is noted by the
 *     caller before the rename, and one that already holds everything is used.
 */

import { promises as fsp, constants } from "fs";
import { createHash } from "crypto";
import path from "@/lib/runtime-path";
import { KEPT_ROLE_FILES_DIR } from "@/lib/agent-roles";
import { canonicalPath, filesBrowseRoot, isInside, isProtectedFilePath, isProtectedResolvedPath } from "@/lib/file-guard";

/** The role's files could not be put aside: none of them was removed, and the uninstall can be asked again. */
export class RoleFilesNotKeptError extends Error {
  constructor(cause: unknown) {
    super(`The role's files could not be kept: ${cause instanceof Error ? cause.message : String(cause)}`);
    this.name = "RoleFilesNotKeptError";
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

/** Names that hold a key, a token or a sign-in, without their ending: `google_token`, `credentials`, `id_ed25519`, … */
const SECRET_NAME_RES = [
  /\.env([._-].*)?$|^\.envrc$/i,
  /^client_secret/i,
  /(^|[\s._-])(tokens?|secrets?|credentials?|creds|passwords?|passwd|passphrases?|oauth2?|(api|private|access|secret)[\s._-]?keys?|auth(-profiles)?)$/i,
  /^id_(rsa|dsa|ecdsa|ed25519)(_sk)?$/i,
  /^[._]?(netrc|npmrc|pypirc|pgpass|htpasswd|dockercfg|git-credentials)$/i,
];
/** A browser's or a tool's saved sign-in, a key store: by the whole name. */
const SECRET_FILE_RE = /(^|[\s._-])(cookies|storage[._-]?state)(\.(json|txt|sqlite\d?|db|jar|ya?ml))?$|\.(p12|pfx|ppk|jks|keystore|kdbx?|session)$/i;
/** Names of that shape that hold none: a template to fill in, a design system's values, program text. */
const NOT_SECRET_NAME_RE = /^\.env\.(example|sample|template)$|^design[._-]tokens\.|\.(tsx?|jsx?|mjs|cjs|py|rb|go|rs|java|kt|php|cs?|cc|cpp|h|swift|sh|css|scss|sass|less|html?|vue|svelte|svg)$/i;
/** Written texts: a brief may be titled after a password or a token, so more is asked of them. */
const PROSE_RE = /\.(md|docx?|pdf|odt|rtf|pptx?)$/i;
/** What a copy of a file has after its name: `~`, `.bak`, ` (1)`, `-backup`, `-2026-12-23`, … */
const COPY_MARK_RE = /(~|\.(bak|backup|old|orig|save|swp|tmp|copy|gz|zip|gpg|asc|enc|\d+)|[\s._-]*\(\d+\)|[\s._-]+(copy|backup|bak|old|orig|\d[\d\s._-]*))$/i;
/** Folders whose whole content is taken for credentials. */
const SECRET_FOLDER_RE = /^\.?(secrets?|credentials?|creds|passwords?|private[._-]?keys?|oauth2?|(mcp|access|api|auth)[._-]tokens?)$/i;
/** A bare text in a folder of tokens; a design system's `tokens/` holds JSON and program text. */
const IN_TOKENS_RE = /(^|\/)\.?tokens?\/(.*\/)?[^/.]+(\.(txt|csv|bin|pickle))?$/i;
/** A private key itself, wherever it stands (a key file, a service account's JSON), not a text that names its header. */
const PRIVATE_KEY_RE = /-----BEGIN [A-Z0-9 ]*PRIVATE KEY( BLOCK)?-----(\\[rn]|\s)*(Proc-Type|Version|[A-Za-z0-9+/=]{8})/;
/** Files of settings, whose text is looked through for a filled-in key, token or password. */
const SETTINGS_FILE_RE = /\.(json|jsonl|ya?ml|toml|ini|cfg|conf|config|properties|plist|xml)$/i;
const SETTING_RE = /(?<![A-Za-z0-9])(?:(?:access|refresh|id|auth|bearer|session|bot|api)[_-]?token|token|client[_-]?secret|(?:secret[_-]?)?(?:api|access|private|secret)[_-]?key|passw(?:or)?d)["']?\s*[:=]\s*["']?([^\s"',;<>{}[\]$]{8,})/gi;
/** How much of a file is read for one: far more than a file that holds a key has. */
const KEY_SCAN_BYTES = 1024 * 1024;

/** `name` without the marks of a copy, and that without its ending(s): `tokens.json.bak` is `tokens`, `credentials (1).csv` is `credentials`. */
function namesOf(name: string): string[] {
  const names = [name];
  for (let at = name; ; ) {
    const next = at.replace(COPY_MARK_RE, "") || at;
    const shorter = next !== at ? next : at.replace(/(?<=.)\.[a-z0-9]{1,10}$/i, "");
    if (shorter === at) return names;
    names.push((at = shorter));
  }
}

function secretName(name: string): boolean {
  const names = namesOf(name);
  if (names.some((n) => NOT_SECRET_NAME_RE.test(n))) return false;
  if (names.some((n) => PROSE_RE.test(n))) return /^(my[\s._-])?[a-z0-9]+$/i.test(names.at(-1)!.replace(/(api|private|access|secret)[\s._-]key/i, "$1key")) && names.some((n) => SECRET_NAME_RES.some((re) => re.test(n)));
  return names.some((n) => SECRET_FILE_RE.test(n) || SECRET_NAME_RES.some((re) => re.test(n)) || isProtectedResolvedPath(`/${n}`));
}

/** Does `rel` hold a credential, by its name, its folder (`.ssh`, `.config/gh`, …) or its text: a private key, a git config's sign-in, a filled-in setting? */
async function holdsSecret(home: string, rel: string): Promise<boolean> {
  const name = path.basename(rel);
  if (secretName(name) || isProtectedResolvedPath(`/${rel}`) || IN_TOKENS_RE.test(rel)) return true;
  const handle = await fsp.open(path.join(home, rel), constants.O_RDONLY | constants.O_NOFOLLOW);
  let text: string;
  try {
    const { buffer, bytesRead } = await handle.read({ buffer: Buffer.alloc(Math.min((await handle.stat()).size, KEY_SCAN_BYTES)) });
    text = buffer.toString("latin1", 0, bytesRead);
  } finally {
    await handle.close();
  }
  if (PRIVATE_KEY_RE.test(text)) return true;
  const names = namesOf(name);
  if (names.some((n) => NOT_SECRET_NAME_RE.test(n))) return false;
  if (/(^|\/)\.git\/(.*\/)?config$/i.test(rel) && /extraheader|https?:\/\/[^\s/]+@/i.test(text)) return true;
  // A settings file, or a text named after a secret. The name of an environment variable in a value's place holds none.
  return names.some((n) => SETTINGS_FILE_RE.test(n) || SECRET_NAME_RES.some((re) => re.test(n))) && [...text.matchAll(SETTING_RE)].some(([, value]) => !/^[A-Z][A-Z0-9_]*$/.test(value));
}

export interface RoleFiles {
  id: string;
  /** The role's display name: the folder is named after it. */
  name: string;
  /** The role's folder: its workspace (OpenClaw) or profile (Hermes). */
  home: string;
  /** The files the install wrote, by their path in `home`, with their sha256 then. */
  installed: Readonly<Record<string, string>>;
  /** Is this path in `home` the runtime's own (a folder: with all it holds)? */
  skip: (rel: string) => boolean | Promise<boolean>;
  /** The folder an uninstall that was cut short noted, by name. */
  kept?: string;
  /** Notes the folder's name before it is there. */
  note: (kept: string) => Promise<void>;
}

/** The files to keep, as paths in `home`. A folder that cannot be read throws: its files would read as none. */
async function filesToKeep(files: RoleFiles): Promise<string[]> {
  const found: string[] = [];
  const walk = async (dir: string): Promise<void> => {
    for (const entry of await fsp.readdir(path.join(files.home, dir), { withFileTypes: true })) {
      const rel = dir ? `${dir}/${entry.name}` : entry.name;
      if ((!entry.isDirectory() && !entry.isFile()) || (await files.skip(rel))) continue;
      if (entry.isDirectory()) {
        if (!isProtectedResolvedPath(`/${rel}`) && !SECRET_FOLDER_RE.test(entry.name)) await walk(rel);
        continue;
      }
      if (files.installed[rel] !== undefined && files.installed[rel] === (await fileHash(path.join(files.home, rel)))) continue;
      if (!(await holdsSecret(files.home, rel))) found.push(rel);
    }
  };
  const home = await fsp.lstat(files.home).catch((err: unknown) => {
    if (codeOf(err) === "ENOENT" || codeOf(err) === "ENOTDIR") return null;
    throw err;
  });
  if (home?.isDirectory()) await walk("");
  return found;
}

async function sameFile(a: string, b: string): Promise<boolean> {
  const [left, right] = await Promise.all([fsp.lstat(a), fsp.lstat(b).catch(() => null)]);
  if (!left.isFile() || !right?.isFile()) return false;
  if (left.ino === right.ino && left.dev === right.dev) return true;
  return left.size === right.size && (await fileHash(a)) === (await fileHash(b));
}

/** The file systems and owners a hard link cannot span: the file is copied there instead. */
const COPY_INSTEAD = new Set(["EXDEV", "EPERM", "EACCES", "EMLINK", "ENOTSUP", "EOPNOTSUPP", "ENOSYS"]);

/** `from`'s bytes at `to` too, on disk and verified. */
async function place(from: string, to: string): Promise<void> {
  try {
    await fsp.link(from, to);
  } catch (err) {
    if (!COPY_INSTEAD.has(codeOf(err))) throw err;
    await fsp.copyFile(from, to, constants.COPYFILE_EXCL);
    const handle = await fsp.open(to, "r");
    await handle.sync().finally(() => handle.close());
  }
  if (!(await sameFile(from, to))) throw new Error(`${path.basename(from)} did not arrive whole`);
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
 * app, or undefined when there is nothing to keep. Asked again, it answers the
 * folder it made while that still holds everything.
 * Throws {@link RoleFilesNotKeptError}; the originals are never touched, and
 * nothing is made or removed where the Files app does not show it.
 */
export async function keepRoleFiles(files: RoleFiles): Promise<string | undefined> {
  const root = path.join(filesBrowseRoot(), KEPT_ROLE_FILES_DIR);
  const shown = (name: string) => `${KEPT_ROLE_FILES_DIR}/${name}`;
  const staging = path.join(root, `.${files.id}.partial`);
  const shownThere = isShown(root);
  try {
    const own = await filesToKeep(files);
    if (shownThere && files.kept && path.basename(files.kept) === files.kept) {
      const there = path.join(root, files.kept);
      let holds = (await fsp.lstat(there).catch(() => null))?.isDirectory() === true;
      for (const rel of own) holds = holds && (await sameFile(path.join(files.home, rel), path.join(there, rel)));
      if (holds) return shown(files.kept);
    }
    if (own.length === 0) return undefined;
    if (!shownThere) throw new Error(`${KEPT_ROLE_FILES_DIR} is not a folder the Files app shows`);
    await fsp.mkdir(root, { recursive: true });
    await fsp.rm(staging, { recursive: true, force: true });
    for (const rel of own) {
      const to = path.join(staging, rel);
      await fsp.mkdir(path.dirname(to), { recursive: true, mode: 0o700 });
      await place(path.join(files.home, rel), to);
    }
    const base = `${files.name.replace(/[/\\:*?"<>|\p{Cc}]/gu, " ").replace(/^[\s.]+|\s+$/g, "") || files.id} ${dayOf(new Date())}`;
    let name = base;
    for (let n = 2; await fsp.lstat(path.join(root, name)).then(() => true, () => false); n += 1) name = `${base} (${n})`;
    await files.note(name);
    await fsp.rename(staging, path.join(root, name));
    console.log(`[agent-roles] kept ${own.length} file(s) of ${files.id} in ${shown(name)}`);
    return shown(name);
  } catch (err) {
    throw new RoleFilesNotKeptError(err);
  } finally {
    if (shownThere) {
      await fsp.rm(staging, { recursive: true, force: true }).catch(() => undefined);
      // Only an empty one goes: a failure leaves no folder behind.
      await fsp.rmdir(root).catch(() => undefined);
    }
  }
}
