/**
 * An upload is never written over the file it replaces (TASK-2446). It is
 * written to a temporary file beside its destination — same folder, so same
 * filesystem and the same ACLs — and renamed over the destination only once
 * the whole body has been accepted. An upload refused part-way (the upload
 * limit, the quota, a body that lied about its size), cut off by the client
 * or failed by the disk leaves the file it would have replaced exactly as it
 * was; only its own temporary file is removed. The rename is atomic: a
 * reader sees the old file or the new one, never a half-written one.
 *
 * The temporary file is a dot-file of a name nothing else uses
 * (`.clawbox-upload-<16 hex>.part`), and the Files listing and search leave
 * it out even with hidden files shown. SERVER ONLY.
 */

import crypto from "crypto";
import fs from "fs";
import path from "@/lib/runtime-path";
import { nextFreeName } from "@/lib/files-move";

/** The name of an upload's temporary file, and nothing else. */
export const UPLOAD_TEMP_RE = /^\.clawbox-upload-[0-9a-f]{16}\.part$/;

/** Is `name` (a bare file name) an upload's temporary file? */
export function isUploadTempName(name: string): boolean {
  return UPLOAD_TEMP_RE.test(name);
}

/** A fresh temporary path for an upload to `destPath`, in the same folder. */
export function uploadTempPath(destPath: string): string {
  return path.join(path.dirname(destPath), `.clawbox-upload-${crypto.randomBytes(8).toString("hex")}.part`);
}

/**
 * An upload that may not replace what is there found something (`conflict`), or
 * a save found the file changed since it was opened (`changed`): nothing was written.
 */
export class UploadClash extends Error {
  constructor(name: string, readonly code: "conflict" | "changed" = "conflict") {
    super(code === "changed" ? `"${name}" has changed since it was opened` : `"${name}" already exists in the destination`);
    this.name = "UploadClash";
  }
}

/**
 * What a file's content is known by from one look to the next (TASK-4061): its
 * own hash. Times and sizes will not do, two writes can share both.
 */
export function contentVersion(bytes: Buffer): string {
  return crypto.createHash("sha256").update(bytes).digest("hex");
}

/** Twice what the Files editor opens. A longer file has no version: it is streamed, and reading it whole would hold up the server. */
export const VERSIONED_MAX_BYTES = 4 * 1024 * 1024;

/** The `contentVersion` of the file there now; null when there is no regular file to read, or one too long for a version. */
function fileVersion(target: string): string | null {
  let fd: number | null = null;
  try {
    // Without O_NONBLOCK the open would wait on a pipe.
    fd = fs.openSync(/* turbopackIgnore: true */ target, fs.constants.O_RDONLY | fs.constants.O_NONBLOCK);
    const stat = fs.fstatSync(fd);
    if (!stat.isFile() || stat.size > VERSIONED_MAX_BYTES) return null;
    const hash = crypto.createHash("sha256");
    const chunk = Buffer.allocUnsafe(64 * 1024);
    for (let got = 0, all = 0; (got = fs.readSync(fd, chunk)) > 0;) {
      // It may have grown since its size was asked.
      if ((all += got) > VERSIONED_MAX_BYTES) return null;
      hash.update(chunk.subarray(0, got));
    }
    return hash.digest("hex");
  } catch {
    return null;
  } finally {
    if (fd !== null) fs.closeSync(fd);
  }
}

/** How an upload lands when it may NOT replace a file of its name; without this it replaces it. */
export interface UploadPlacing {
  /** A taken name throws `UploadClash`, or the upload takes the next free one, numbered as a move numbers it. */
  conflict: "fail" | "rename";
  /** The view's own say on a numbered name. */
  allows: (name: string) => boolean;
}

const NO_HARD_LINKS = new Set(["EPERM", "ENOTSUP", "EOPNOTSUPP", "ENOSYS"]);

/**
 * Give the temporary file the name `target` only if nothing has it, in one
 * step of the filesystem's own: EEXIST, with nothing touched, when the name is
 * taken, also by a file that arrived a moment ago. A disk without hard links
 * (FAT, some network folders) gets a copy instead, written only into a file the
 * copy itself created: a name is never renamed onto, so nothing is replaced.
 */
async function landOnFreeName(tempReal: string, target: string): Promise<void> {
  try {
    fs.linkSync(/* turbopackIgnore: true */ tempReal, target);
  } catch (err) {
    if (!NO_HARD_LINKS.has((err as NodeJS.ErrnoException)?.code ?? "")) throw err;
    await fs.promises.copyFile(/* turbopackIgnore: true */ tempReal, target, fs.constants.COPYFILE_EXCL);
  }
  // It has landed: a second name that will not go away does not make that a failure.
  try { fs.unlinkSync(/* turbopackIgnore: true */ tempReal); } catch { /* best effort */ }
}

/** `landOnFreeName` under the upload's own name, else as `placing` says; answers where it landed. */
async function placeWithoutReplacing(tempReal: string, wanted: string, placing: UploadPlacing): Promise<string> {
  const dir = path.dirname(wanted);
  const name = path.basename(wanted);
  let target = wanted;
  for (;;) {
    try {
      await landOnFreeName(tempReal, target);
      return target;
    } catch (err) {
      if ((err as NodeJS.ErrnoException)?.code !== "EEXIST") throw err;
    }
    const free = placing.conflict === "rename" ? nextFreeName(dir, name) : null;
    if (!free || !placing.allows(free)) throw new UploadClash(name);
    target = path.join(dir, free);
  }
}

/**
 * Put a fully accepted upload in place: the temporary file at `tempReal`
 * (the path its descriptor was judged at, for a member of staff) is renamed
 * to the destination's name IN THE SAME FOLDER, so the rename can never land
 * anywhere the temporary file could not. A regular file it replaces passes
 * its permission bits on, as writing over it in place used to keep them; a
 * link of that name is replaced, never written through. Throws what the
 * filesystem throws (EISDIR for a folder of that name …) — the caller then
 * removes the temporary file and the destination is untouched. Answers
 * where it landed, the size of the regular file it replaced (0 for none) and
 * the size it landed.
 *
 * `admit`, when given, is asked first — synchronously, with the sizes of the
 * file to land and of the file the rename would replace, read right before
 * it with nothing awaited in between — and a `false` from it calls the
 * rename off: null, the destination untouched and the temporary file left
 * for the caller to remove (TASK-2663, a home's quota checked at the commit).
 *
 * With `placing` it replaces nothing (TASK-4061): see `UploadPlacing`. With
 * `opened` it replaces only the file of that version: any other, or none,
 * throws `UploadClash`; `*` replaces whatever is there. Either answers the
 * `version` that landed.
 */
export async function commitUploadTemp(
  tempReal: string,
  destPath: string,
  admit?: (sizes: { landedBytes: number; replacedBytes: number }) => boolean,
  placing?: UploadPlacing,
  opened?: string,
): Promise<{ target: string; replacedBytes: number; landedBytes: number; version: string | null } | null> {
  const target = path.join(path.dirname(tempReal), path.basename(destPath));
  let replaced: fs.Stats | null = null;
  try {
    replaced = fs.lstatSync(/* turbopackIgnore: true */ target);
  } catch {
    replaced = null;
  }
  // What the rename actually replaces, read right before it with nothing
  // awaited in between: another upload of the same name may have landed
  // since this one began, so the size seen at its start can be stale.
  const replacedBytes = !placing && replaced?.isFile() ? replaced.size : 0;
  const landed = fs.lstatSync(/* turbopackIgnore: true */ tempReal);
  const landedBytes = landed.isFile() ? landed.size : 0;
  if (admit && !admit({ landedBytes, replacedBytes })) return null;
  // Taken before it lands: after that, someone else may have written already.
  const version = opened === undefined ? null : fileVersion(tempReal);
  if (placing) return { target: await placeWithoutReplacing(tempReal, target, placing), replacedBytes, landedBytes, version };
  if (replaced?.isFile()) fs.chmodSync(/* turbopackIgnore: true */ tempReal, replaced.mode & 0o7777);
  // Compared and renamed with nothing awaited in between, and in one rename: the
  // name holds the old file or the new one at every moment.
  if (opened !== undefined && opened !== "*") {
    const now = fileVersion(target);
    // The very bytes sent are there already: this save, sent again because its answer was lost.
    const sentBefore = now !== null && now === version;
    if (now !== opened && !sentBefore) throw new UploadClash(path.basename(target), "changed");
  }
  fs.renameSync(/* turbopackIgnore: true */ tempReal, target);
  return { target, replacedBytes, landedBytes, version };
}
