import { NextRequest, NextResponse } from "next/server";
import fs from "fs";
import fsp from "fs/promises";
import path from "@/lib/runtime-path";
import { Readable } from "stream";
import { pipeline } from "stream/promises";
import Busboy from "busboy";
import { boundedBody } from "@/lib/bounded-body";
import { DISK_FREE_RESERVE_BYTES } from "@/lib/disk-reserve";
import { filesBrowseRoot } from "@/lib/file-guard";
import { openInMemberView, unlinkInMemberView, type FilesFence } from "@/lib/files-scope";
import { filesFenceFor } from "@/lib/files-scope-server";
import { MAX_MOVE_ITEMS, moveEntries, nameTaken, type MoveConflictPolicy, type MoveResult } from "@/lib/files-move";
import { summarizeSelectionForZip, zipSelectionStream } from "@/lib/zip-stream";
import { issueZipTicket, redeemZipTicket, uniqueArchiveNames } from "@/lib/zip-tickets";
import { contentDisposition } from "@/lib/content-disposition";
import { guardedMove, memberHomeChanged, type GuardedMove, noteLanded, uploadWritingUnder, userUploadGuard, type UploadBound, type UploadGuard } from "@/lib/user-upload-guard";
import { isUploadTempName, UploadClash, uploadTempPath, type UploadPlacing } from "@/lib/upload-temp";
import { isSameOriginRequest } from "@/lib/same-origin";

function formatBytes(bytes: number): string {
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
  if (bytes < 1024 * 1024 * 1024) return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
  return `${(bytes / (1024 * 1024 * 1024)).toFixed(1)} GB`;
}

// Once per process, not per request: a filesystem statfs cannot read is a
// property of the box, and a line per upload would only bury the one that
// says so.
let warnedUnmeasurable = false;

/**
 * Bytes free on the disk `dir` sits on — the DESTINATION's disk, never the
 * checkout's, or an NVMe/SD split box gets the wrong number — or null when
 * statfs will not say. Null is deliberately not 0: "no room" and "could not
 * look" have different answers below, and the old 0 refused every declared
 * upload on a box whose statfs failed, with a message that said the disk was
 * full.
 */
function measureAvailableDiskBytes(dir: string): number | null {
  try {
    const stat = fs.statfsSync(dir);
    return stat.bavail * stat.bsize;
  } catch {
    if (!warnedUnmeasurable) {
      warnedUnmeasurable = true;
      console.warn("[files] could not measure free space; uploads proceed without the disk reserve");
    }
    return null;
  }
}

/** The listing's `availableSpace`, which has always said 0 when nothing could be measured. */
function getAvailableDiskBytes(dir: string): number {
  return measureAvailableDiskBytes(dir) ?? 0;
}

/** Bytes an upload into `dir` may add before the disk drops under the box's reserve; null when the disk will not say. */
function uploadRoom(dir: string): number | null {
  const available = measureAvailableDiskBytes(dir);
  return available === null ? null : Math.max(0, available - DISK_FREE_RESERVE_BYTES);
}

// How often a running upload asks the disk again. A budget measured once at
// request start is not a bound: two uploads at once (the owner's window and
// the agent's bearer, or a script that never waits) are each granted the
// whole room and together cross the reserve. 64 MiB is one statfs per few
// hundred milliseconds of a LAN upload — cheap — and far under the reserve,
// so nothing can slip a reserve's worth past between two measurements.
const REMEASURE_EVERY_BYTES = 64 * 1024 * 1024;

/**
 * The ceiling `boundedBody` asks on every chunk: the bytes already through
 * plus the room the disk reports NOW, re-read every `REMEASURE_EVERY_BYTES`.
 * The bytes through are near enough on disk — what the write stream still
 * holds is tens of kilobytes against a half-gigabyte reserve. A disk statfs
 * cannot read gets no ceiling at all (Infinity), the way a project import
 * proceeds when `freeBytes` answers null: refusing every upload on such a
 * box would make the Files app unusable to fix a problem it did not cause.
 */
function uploadBudget(dir: string): (bytesPassed: number) => number {
  let ceiling = Infinity;
  let measuredAt = -Infinity;
  return (bytesPassed) => {
    if (bytesPassed - measuredAt >= REMEASURE_EVERY_BYTES) {
      measuredAt = bytesPassed;
      const room = uploadRoom(dir);
      ceiling = room === null ? Infinity : bytesPassed + room;
    }
    return ceiling;
  };
}

// What a multipart body carries beyond the file itself: boundaries, part
// headers, the two fields the limits allow. The body meter grants it on top of
// the disk's room so a file that fits exactly is not refused for its framing.
const MULTIPART_HEADROOM_BYTES = 1024 * 1024;

// What that framing actually comes to for the one file part and two small
// fields the parser allows: a declared body this much over a file's room is
// over it for certain.
const MULTIPART_FRAMING_BYTES = 8 * 1024;

// An upload the route turned away, with the status the caller reads and a
// code a screen can act on. Anything else that escapes the promise below is
// ours — a permission problem, a genuine write error — and stays a 500.
class UploadRefused extends Error {
  constructor(
    message: string,
    readonly status: number,
    readonly code: string,
    /** Numbers a screen words the refusal with (the limit, what the home holds). */
    readonly extra: Record<string, number> = {},
  ) {
    super(message);
    this.name = "UploadRefused";
  }
}

const DISK_FULL = `Not enough disk space: the upload would leave the disk under its ${formatBytes(DISK_FREE_RESERVE_BYTES)} reserve.`;

/**
 * The refusal for an upload a bound stopped (src/lib/user-upload-guard.ts):
 * the user's upload limit or home quota, else the disk's reserve.
 */
function boundRefusal(guard: UploadGuard, bound: UploadBound): UploadRefused {
  const r = guard.refusalFor(bound);
  if (!r) return new UploadRefused(DISK_FULL, 507, "disk_full");
  const { error, code, ...numbers } = r.body;
  return new UploadRefused(error, r.status, code, numbers as Record<string, number>);
}

function refusal(err: unknown): { status: number; body: { error: string; code: string } & Record<string, unknown> } {
  if (err instanceof UploadRefused) return { status: err.status, body: { error: err.message, code: err.code, ...err.extra } };
  if (err instanceof UploadClash) return { status: 409, body: { error: err.message, code: err.code } };
  return { status: 500, body: { error: `Upload failed: ${err instanceof Error ? err.message : String(err)}`, code: "upload_failed" } };
}

/**
 * `?conflict=` on either upload, the move's own word (TASK-4061): `rename`
 * keeps both, anything else refuses a taken name 409 `conflict` with nothing
 * written. A caller that does not send it replaces the file, as ever.
 */
function uploadPlacing(req: NextRequest, fence: FilesFence, dir: string): UploadPlacing | undefined {
  const asked = req.nextUrl.searchParams.get("conflict");
  if (asked === null) return undefined;
  return { conflict: asked === "rename" ? "rename" : "fail", allows: (name) => fence.resolve(path.join(dir, name)) !== null };
}

/**
 * Remove an upload's temporary file after a refusal or a failure: a member's
 * by the path its descriptor was judged at (judged once more), the owner's
 * only when the fence still resolves it to itself — the containment the
 * write was admitted under, re-established for the unlink (CodeQL
 * js/path-injection asks every unlink to vouch for its own argument).
 */
function discardUploadTemp(fence: FilesFence, created: string): void {
  const target = path.resolve(created);
  if (fence.scope.kind === "member") {
    unlinkInMemberView(fence, target);
    return;
  }
  if (fence.resolve(fence.relOf(target)) !== target) return;
  try { fs.unlinkSync(/* turbopackIgnore: true */ target); } catch { /* best effort */ }
}

export const dynamic = "force-dynamic";

const BASE_DIR = filesBrowseRoot();

/*
 * WHERE A PATH MAY LEAD is the fence's question now (src/lib/files-scope.ts,
 * TASK-2377): the owner's view is the rule this file always spelled — the
 * browse root, the root's own string for `""`, an absolute path under it
 * accepted, `~/..hidden` a legitimate name, every secret store refused — and a
 * member of staff on an organisation box gets their own home and the shared
 * folder instead. Every read, write, rename and download below funnels through
 * `fence.resolve`, the single chokepoint the old `safePath` was.
 */

// Folders the search walks past. A home directory's weight is almost entirely
// node_modules: searching from Home spent the whole 20,000-entry budget inside
// one of them, so the answer was a page of dependency paths and NOTHING from
// the tree the owner keeps files in — while the banner said "first 61 shown",
// as if the rest were merely not displayed. The folder itself is still
// reported when its own name matches; only the descent into it is skipped.
const SEARCH_SKIPPED_DIRS = new Set(["node_modules", ".git", ".cache", ".npm", "__pycache__", ".venv"]);

// Recursive name search rooted at `rootAbs`. Breadth-first so shallow matches
// surface first; bounded by MAX_SCANNED/MAX_MATCHES so a search over a large
// home directory can't hang the request or exhaust memory. Symlinked
// directories are reported (if their name matches) but never traversed —
// `dirent.isDirectory()` is false for symlinks, which avoids cycle loops.
async function searchTree(fence: FilesFence, rootAbs: string | string[], query: string, includeHidden: boolean) {
  const MAX_MATCHES = 300;
  const MAX_SCANNED = 20000;
  const matches: Array<{
    name: string;
    type: "file" | "directory";
    size: number | null;
    modified: string;
    path: string;
  }> = [];
  const queue: string[] = Array.isArray(rootAbs) ? [...rootAbs] : [rootAbs];
  let head = 0;
  let scanned = 0;
  // WHY the walk ended, not just that it did: "the match list is full" and
  // "the tree was too big to finish" are different answers and the banner
  // above the results words them differently.
  let stoppedBy: "matches" | "scanned" | null = null;

  while (head < queue.length) {
    const dir = queue[head++];
    let entries: fs.Dirent[];
    try {
      entries = await fsp.readdir(dir, { withFileTypes: true });
    } catch {
      continue; // unreadable dir (permissions) — skip it
    }
    for (const dirent of entries) {
      if (scanned >= MAX_SCANNED) { stoppedBy = "scanned"; break; }
      scanned++;
      const name = dirent.name;
      if (!includeHidden && name.startsWith(".")) continue;
      // An upload still being written (src/lib/upload-temp.ts) is nobody's file yet.
      if (isUploadTempName(name)) continue;
      const isDir = dirent.isDirectory();
      const full = path.join(dir, name);
      // Never surface or descend into secret stores, even with ?hidden=1 —
      // nor, for a member of staff, into a link that leads out of their view.
      if (!fence.allows(full)) continue;
      if (name.toLowerCase().includes(query)) {
        let size: number | null = null;
        let modified = "";
        try {
          const s = await fsp.stat(full);
          size = isDir ? null : s.size;
          modified = s.mtime.toISOString();
        } catch { /* stat may fail on a broken symlink — still list the name */ }
        matches.push({
          name,
          type: isDir ? "directory" : "file",
          size,
          modified,
          path: fence.relOf(full),
        });
        if (matches.length >= MAX_MATCHES) { stoppedBy = "matches"; break; }
      }
      if (isDir && !SEARCH_SKIPPED_DIRS.has(name)) queue.push(full);
    }
    if (stoppedBy) break;
  }

  return { files: matches, search: query, truncated: stoppedBy !== null, stoppedBy };
}

function ensureBaseDir(fence: FilesFence) {
  // A member of staff's folders are prepared by the fence itself.
  if (fence.scope.kind !== "owner") return;
  try { if (!fs.existsSync(BASE_DIR)) fs.mkdirSync(BASE_DIR, { recursive: true }); } catch { /* read-only fs */ }
  // Ensure standard home subdirectories exist (skip when FILES_ROOT is explicitly set, e.g. tests)
  if (!process.env.FILES_ROOT) {
    for (const sub of ["Documents", "Downloads", "Desktop"]) {
      const p = path.join(BASE_DIR, sub);
      try { if (!fs.existsSync(p)) fs.mkdirSync(p, { recursive: true }); } catch { /* read-only fs */ }
    }
  }
}

/**
 * The items a request names by browse-relative path, or why they cannot be
 * taken: a list of 1..`max` non-empty strings, each through `fence.resolve` (the
 * browse root itself is never an item). Shared by the selection's ZIP and its
 * move so the two read a selection the same way.
 */
function parseItemPaths(raw: unknown, max: number): { ok: true; paths: string[] } | { ok: false; response: NextResponse } {
  if (!Array.isArray(raw) || raw.length === 0 || raw.length > max || !raw.every((p) => typeof p === "string" && p.length > 0)) {
    return { ok: false, response: NextResponse.json({ error: `paths must list 1 to ${max} items`, code: "invalid" }, { status: 400 }) };
  }
  return { ok: true, paths: raw as string[] };
}

/** Items one selection ZIP may name; the archive's own entry cap still applies to what they hold. */
const MAX_ZIP_SELECTION = 10_000;

/**
 * `{ action: "zip", paths }` — a selection as one ZIP. Answers what the archive
 * would hold (the folder download's `check=1` shape) and a ticket the download
 * link redeems; see src/lib/zip-tickets.ts for why the list is not in the link.
 */
async function selectionZipTicket(fence: FilesFence, dirAbs: string | null, raw: unknown): Promise<NextResponse> {
  const parsed = parseItemPaths(raw, MAX_ZIP_SELECTION);
  if (!parsed.ok) return parsed.response;
  const items: { rel: string; abs: string }[] = [];
  for (const rel of parsed.paths) {
    const abs = fence.resolve(rel);
    if (!abs || (fence.scope.kind === "owner" && fence.isRoot(abs))) return NextResponse.json({ error: "Invalid path", code: "invalid_path", path: rel }, { status: 400 });
    if (!fs.existsSync(/* turbopackIgnore: true */ abs)) {
      return NextResponse.json({ error: "Not found", code: "not_found", path: rel }, { status: 404 });
    }
    items.push({ rel: fence.relOf(abs), abs });
  }
  const names = uniqueArchiveNames(items.map((item) => path.basename(item.abs)));
  let summary;
  try {
    summary = await summarizeSelectionForZip(items.map((item, i) => ({ abs: item.abs, name: names[i] })), undefined, fence.allows);
  } catch {
    return NextResponse.json({ error: "Failed to read the selection" }, { status: 500 });
  }
  const archiveName = !dirAbs || fence.isRoot(dirAbs) ? "selection.zip" : `${path.basename(dirAbs)}-selection.zip`;
  const body = { name: archiveName, ...summary };
  if (summary.tooMany) {
    return NextResponse.json(
      { ...body, error: `This selection holds more than ${summary.limit} files and folders — too many for one ZIP`, code: "too_many_entries" },
      { status: 413 },
    );
  }
  const ticket = issueZipTicket({ rels: items.map((item) => item.rel), names, archiveName, scope: fence.key });
  return NextResponse.json({ ...body, ticket });
}

/** `GET ?zip=<ticket>` — the selection's archive, streamed as it is read. */
function selectionZipDownload(fence: FilesFence, ticketId: string): NextResponse {
  const found = redeemZipTicket(ticketId);
  // Redeemed only in the view that issued it: one person's selection is never
  // read again against another person's folders. The same 404 as an expired one.
  const ticket = found && (found.scope ?? "owner") === fence.key ? found : null;
  if (!ticket) {
    return NextResponse.json({ error: "This download has expired. Select the items and download them again.", code: "zip_expired" }, { status: 404 });
  }
  // Re-judged NOW: the ticket vouches for what was selected, not for what the
  // paths lead to by the time the bytes are read.
  const items: { abs: string; name: string }[] = [];
  ticket.rels.forEach((rel, i) => {
    const abs = fence.resolve(rel);
    if (abs && !(fence.scope.kind === "owner" && fence.isRoot(abs))) items.push({ abs, name: ticket.names[i] });
  });
  const stream = zipSelectionStream(items, { allowed: fence.allows });
  stream.on("error", (err) => console.error("[files] selection ZIP stopped:", err instanceof Error ? err.message : err));
  return new NextResponse(Readable.toWeb(stream) as unknown as ReadableStream, {
    headers: {
      "Content-Disposition": contentDisposition("attachment", ticket.archiveName),
      "Content-Type": "application/zip",
      "Cache-Control": "no-store",
      "X-Content-Type-Options": "nosniff",
    },
  });
}

/**
 * `{ action: "move", paths, conflict }` into the request's `dir` — the Files
 * app's "Move to…" and its drag-and-drop. See src/lib/files-move.ts for the
 * rules.
 */
async function moveAction(fence: FilesFence, destAbs: string | null, body: Record<string, unknown>, limitedUser: string | null): Promise<NextResponse> {
  const parsed = parseItemPaths(body.paths, MAX_MOVE_ITEMS);
  if (!parsed.ok) return parsed.response;
  const conflict: MoveConflictPolicy = body.conflict === "rename" || body.conflict === "skip" ? body.conflict : "fail";
  // A source that leads out of the view (a member's link into the owner's
  // home) is refused like a path that does not resolve.
  const sources = parsed.paths.map((rel) => {
    const abs = fence.resolve(rel);
    return { rel, abs: abs && fence.allows(abs) ? abs : null };
  });
  // Nothing an upload is still writing into moves, for anyone: the upload
  // writes a temporary file beside its destination (src/lib/upload-temp.ts)
  // and renames it into place at the end — a folder moved from under it would
  // strand that file where neither the rename nor the cleanup can reach it.
  if (sources.some((s) => s.abs !== null && uploadWritingUnder(s.abs))) {
    return NextResponse.json(
      { error: "Something in this selection is still being uploaded. Move it once the upload has finished.", code: "upload_in_progress" },
      { status: 409 },
    );
  }
  // What a move brings into a member's home from Shared counts against their
  // quota: it is measured and moved under the home's lock, and every source is
  // asked again — still being uploaded? changed since it was measured? — with
  // nothing awaited between those answers and the renames
  // (src/lib/user-upload-guard.ts).
  let guarded: GuardedMove<MoveResult>;
  try {
    guarded = await guardedMove({ limitedUser, fence, destAbs, sources: sources.map((s) => s.abs) }, () => {
      const moved = moveEntries({
        root: fence.scope.kind === "owner" ? fence.scope.base : BASE_DIR,
        destAbs,
        conflict,
        sources,
        isRoot: fence.isRoot,
        relOfTarget: fence.relOf,
        allowsTarget: fence.allows,
      });
      // Where each item landed, before anything else runs: a move into a
      // member's home that measured the folder one landed in measures again.
      if (moved.ok && destAbs) for (const item of moved.outcome.moved) noteLanded(path.join(destAbs, item.name));
      return moved;
    });
  } finally {
    memberHomeChanged(fence);
  }
  if ("refusal" in guarded) return NextResponse.json(guarded.refusal.body, { status: guarded.refusal.status });
  const result = guarded.value;
  if (!result.ok) return NextResponse.json(result.refusal.body, { status: result.refusal.status });
  const { moved, skipped, failed } = result.outcome;
  return NextResponse.json({ ok: failed.length === 0, moved, skipped, failed });
}

// GET /setup-api/files?dir=relative/path  (or ?zip=<ticket> — a selection's ZIP)
export async function GET(req: NextRequest) {
  const scoped = await filesFenceFor(req);
  if (!scoped.ok) return scoped.response;
  const { fence } = scoped;
  ensureBaseDir(fence);
  const zipTicket = req.nextUrl.searchParams.get("zip");
  if (zipTicket !== null) return selectionZipDownload(fence, zipTicket);
  const dir = req.nextUrl.searchParams.get("dir") ?? "";

  // A member of staff's top folder: their home and the shared folder, nothing
  // to stat or write. A search from it walks both.
  if (fence.isVirtualRoot(dir)) {
    const searchAtRoot = req.nextUrl.searchParams.get("search");
    const roots = fence.scope.kind === "member" ? fence.scope.roots.map((root) => root.real) : [];
    if (searchAtRoot && searchAtRoot.trim()) {
      const includeHidden = req.nextUrl.searchParams.get("hidden") === "1";
      return NextResponse.json(await searchTree(fence, roots, searchAtRoot.trim().toLowerCase(), includeHidden));
    }
    return NextResponse.json({ files: fence.rootEntries(), availableSpace: roots[0] ? getAvailableDiskBytes(roots[0]) : 0, virtualRoot: true, view: "member" });
  }

  const abs = fence.resolve(dir);
  if (!abs) return NextResponse.json({ error: "Invalid path" }, { status: 400 });

  if (!fs.existsSync(/* turbopackIgnore: true */ abs)) {
    // Auto-create if it's the base dir
    if (fence.scope.kind === "owner" && fence.isRoot(abs)) {
      fs.mkdirSync(abs, { recursive: true });
    } else {
      return NextResponse.json({ error: "Directory not found" }, { status: 404 });
    }
  }

  let stat: fs.Stats;
  try {
    stat = fs.statSync(/* turbopackIgnore: true */ abs);
  } catch (err) {
    const code = (err as NodeJS.ErrnoException)?.code;
    if (code === "EACCES" || code === "EPERM") {
      return NextResponse.json({ error: "Permission denied" }, { status: 403 });
    }
    return NextResponse.json({ error: "Failed to read directory" }, { status: 500 });
  }
  if (!stat.isDirectory()) return NextResponse.json({ error: "Not a directory" }, { status: 400 });

  // Recursive search mode: walk the tree from `abs` and return matches with
  // each one's path relative to the files root. Hidden files are excluded
  // unless ?hidden=1, which also keeps the walk fast (heavy dot-dirs like
  // .cache/.npm are skipped by default).
  const searchRaw = req.nextUrl.searchParams.get("search");
  if (searchRaw && searchRaw.trim()) {
    const includeHidden = req.nextUrl.searchParams.get("hidden") === "1";
    return NextResponse.json(await searchTree(fence, abs, searchRaw.trim().toLowerCase(), includeHidden));
  }

  // Return everything including dotfiles. The client (FilesApp) hides
  // them by default and toggles visibility via the visibility/visibility_off
  // button — filtering server-side would defeat that toggle.
  let entries: string[];
  try {
    entries = fs.readdirSync(/* turbopackIgnore: true */ abs);
  } catch (err) {
    // A 700 / root-owned directory yields EACCES from scandir — return a clean
    // 403 instead of a 500 that leaks the absolute path in the syscall string.
    const code = (err as NodeJS.ErrnoException)?.code;
    if (code === "EACCES" || code === "EPERM") {
      return NextResponse.json({ error: "Permission denied" }, { status: 403 });
    }
    return NextResponse.json({ error: "Failed to read directory" }, { status: 500 });
  }
  const files = entries
    // An upload still being written (src/lib/upload-temp.ts) is nobody's file yet.
    .filter((name) => !isUploadTempName(name))
    .map((name) => {
      try {
        const fullPath = path.join(abs, name);
        // Keep secret stores out of the listing entirely (not just un-openable),
        // and, for a member of staff, any link that leads out of their view.
        if (!fence.allows(fullPath)) return null;
        const s = fs.statSync(fullPath);
        return {
          name,
          type: s.isDirectory() ? "directory" : "file",
          size: s.isDirectory() ? null : s.size,
          modified: s.mtime.toISOString(),
        };
      } catch {
        return null;
      }
    })
    .filter(Boolean);

  const availableSpace = getAvailableDiskBytes(abs);
  // `view: "member"` tells the Files app to offer the member's own places
  // (Home, Shared) instead of the owner's.
  return NextResponse.json({ files, availableSpace, ...(fence.scope.kind === "member" ? { view: "member" } : {}) });
}

// POST /setup-api/files?dir=relative/path
// Body: multipart (file upload; `&conflict=`, see uploadPlacing) OR JSON { action: "mkdir", name: "..." }
export async function POST(req: NextRequest) {
  if (!isSameOriginRequest(req)) {
    return NextResponse.json({ error: "This can only be done from this ClawBox's own pages.", code: "cross_origin" }, { status: 403 });
  }
  const scoped = await filesFenceFor(req);
  if (!scoped.ok) return scoped.response;
  const { fence, limitedUser } = scoped;
  ensureBaseDir(fence);
  const dir = req.nextUrl.searchParams.get("dir") ?? "";
  const atVirtualRoot = fence.isVirtualRoot(dir);
  const abs = atVirtualRoot ? null : fence.resolve(dir);
  const contentType = req.headers.get("content-type") ?? "";
  if (!abs) {
    // The member's top folder holds their two folders and nothing else: a
    // selection's ZIP may be made there, nothing may be written there.
    if (atVirtualRoot && !contentType.includes("multipart/form-data")) {
      const parsedBody: unknown = await req.json().catch(() => null);
      const body = (parsedBody && typeof parsedBody === "object" ? parsedBody : {}) as Record<string, unknown>;
      if (body.action === "zip") return selectionZipTicket(fence, null, body.paths);
      if (body.action === "resolve") return resolveAction(fence, body.filePath);
      return NextResponse.json({ error: "Choose Home or Shared first", code: "virtual_root" }, { status: 400 });
    }
    return NextResponse.json(atVirtualRoot ? { error: "Choose Home or Shared first", code: "virtual_root" } : { error: "Invalid path" }, { status: 400 });
  }

  if (contentType.includes("multipart/form-data")) {
    if (!req.body) return NextResponse.json({ error: "No body" }, { status: 400 });
    if (!fs.existsSync(/* turbopackIgnore: true */ abs)) fs.mkdirSync(abs, { recursive: true });

    // Two bounds, because the finding was two holes. Busboy's `limits` count
    // the parts, files and fields (a thousand-part body used to open a
    // thousand write streams and report the last), and the body meter holds
    // the bytes to the disk's room, re-measured as it goes. The file limit is
    // the room measured ONCE plus busboy's one sentinel byte, so a file that
    // fits exactly is accepted whole and only a larger one trips `limit`; the
    // meter around the source carries the framing's headroom and is what
    // notices a disk that filled from elsewhere while this upload ran.
    // The bounds (src/lib/user-upload-guard.ts): the disk's room for
    // everyone, and for a user other than the owner their upload limit and —
    // into their own home — their quota. A body that declares more than the
    // limit or the quota is refused before a byte of it is read.
    const placing = uploadPlacing(req, fence, dir);
    const guard = await userUploadGuard({ limitedUser, fence, destPath: abs, disk: uploadBudget(abs) });
    const declared = parseInt(req.headers.get("content-length") ?? "0", 10);
    // The quota waits for the part's name (a file it replaces gives its room back).
    const early = Number.isFinite(declared) ? guard.precheck(declared - MULTIPART_FRAMING_BYTES, { quota: false }) : null;
    if (early) {
      guard.finish(null);
      return NextResponse.json(early.body, { status: early.status });
    }
    const bounded = boundedBody(req.body, {
      limit: (passed: number) => {
        const ceiling = guard.ceiling(passed);
        return ceiling === Infinity ? Infinity : ceiling + MULTIPART_HEADROOM_BYTES;
      },
      message: DISK_FULL,
    });

    // Every path a write was opened on, so a failure — at any part, from any
    // cause — unlinks all of them and not only the last. Hoisted with the
    // writes so the cleanup can wait for each stream to stop before unlinking:
    // an unlink that races a write just gets the bytes written back under it.
    const written: string[] = [];
    const pendingWrites: Promise<unknown>[] = [];
    // The part's temporary file and the destination it is renamed to on success.
    // (Declared through a cast: it is set inside the parser's callbacks, which
    // TypeScript's narrowing of the `null` start does not see.)
    let staged = null as { temp: string; dest: string } | null;
    try {
      const result = await new Promise<{ name: string; path: string }>((resolve, reject) => {
        const busboy = Busboy({
          headers: { "content-type": contentType },
          // Browsers send a multipart `filename` as raw UTF-8; busboy's default
          // `defParamCharset` is latin1, which turns a Cyrillic name into mojibake
          // (SUP-1026). RFC 5987 `filename*` values still carry their own charset.
          defParamCharset: "utf8",
          limits: {
            files: 1,
            parts: 4,
            fields: 2,
            fieldSize: 1024,
            fileSize: guard.initialMax === Infinity ? Infinity : guard.initialMax + 1,
          },
        });
        let fileName = "";
        let absPath = "";
        const fileWrites: Promise<void>[] = [];
        let settled = false;
        let activeFileStream: Readable | null = null;
        let activeWrite: fs.WriteStream | null = null;
        // Assigned once the body is adapted, below; nothing can emit before
        // `pipe`, so it is never still null by the time an abort can fire.
        let nodeStream: Readable | null = null;

        /**
         * The single way this upload fails. Rejecting alone stops nothing —
         * busboy's `fileSize` limit TRUNCATES: it raises `limit` on the part,
         * ends the stream, and the pipeline then resolves on a cut file that
         * this route would have answered `ok: true` for. And a source that
         * dies mid-part leaves busboy and the write alive, the write never
         * settles, and the route answers nothing at all (the attachments
         * route's documented hang). So every limit, parser, part, write and
         * source error comes through here and tears down all three stages
         * before rejecting. Idempotent, because the teardown makes the other
         * handlers fire in turn.
         */
        const fail = (error: unknown) => {
          if (settled) return;
          settled = true;
          const cause = error instanceof Error ? error : new Error(String(error));
          // The claim is synchronous, the teardown one tick later: busboy
          // emits `limit` from inside its own write loop and touches the part
          // it just emitted on right after (busboy 1.6.0, multipart.js:480),
          // so destroying it from within the handler throws inside the parser
          // — an unhandled rejection, with the caller still answered. Nothing
          // can resolve in the gap, because `settled` is already taken.
          process.nextTick(() => {
            nodeStream?.unpipe(busboy);
            nodeStream?.destroy();
            activeFileStream?.destroy(cause);
            activeWrite?.destroy(cause);
            busboy.destroy();
            reject(error);
          });
        };

        const resolveOnce = () => {
          if (settled) return;
          settled = true;
          resolve({ name: fileName, path: absPath });
        };

        const tooMany = (what: string) => () => fail(new UploadRefused(`Too many multipart parts: ${what}`, 413, "too_many_parts"));
        busboy.on("filesLimit", tooMany("one file per request"));
        busboy.on("partsLimit", tooMany("at most four parts"));
        busboy.on("fieldsLimit", tooMany("at most two fields"));

        busboy.on("file", (_field, fileStream, info) => {
          activeFileStream = fileStream as unknown as Readable;
          fileStream.on("error", fail);
          // busboy also hands `file` an application/octet-stream part that
          // carries no filename (`filename` is undefined, @types/busboy 1.5.5).
          // With nothing to name the file after, the join below would resolve
          // to the folder itself, so the part is refused here.
          const partName = info.filename;
          const destPath = partName ? fence.resolve(path.join(dir, partName)) : null;
          if (!partName || !destPath) {
            fileStream.resume();
            fail(new UploadRefused("Invalid destination", 400, "invalid_destination"));
            return;
          }
          // Said before the bytes are taken in; the commit asks again.
          if (placing?.conflict === "fail" && nameTaken(destPath)) {
            fileStream.resume();
            fail(new UploadClash(path.basename(destPath)));
            return;
          }
          fileName = partName;
          absPath = destPath;
          // A file of that name gives its room back to the quota, which is
          // then held on the part's own bytes — and a body that declared more
          // than the room is refused here, before the file it would replace
          // is opened (and truncated).
          guard.destination(destPath);
          if (declared > MULTIPART_FRAMING_BYTES && declared - MULTIPART_FRAMING_BYTES > guard.quotaCeiling(0)) {
            fileStream.resume();
            fail(boundRefusal(guard, "quota"));
            return;
          }
          let fileBytes = 0;
          fileStream.on("data", (chunk: Buffer) => {
            fileBytes += chunk.length;
            if (fileBytes > guard.quotaCeiling(fileBytes)) fail(boundRefusal(guard, "quota"));
          });
          // The truncation trap: without this, an oversize part is cut at
          // the limit, the pipeline resolves, and the caller is told the
          // upload worked.
          fileStream.on("limit", () => fail(boundRefusal(guard, guard.initialBound)));
          // Written to a temporary file beside the destination, which is
          // renamed over it only once the whole part has been accepted: a
          // refusal or a failure part-way leaves the file it would replace
          // as it was (src/lib/upload-temp.ts). A member's temporary file is
          // judged by the descriptor opened, as their download is.
          const temp = uploadTempPath(destPath);
          let member: { fd: number; real: string } | null = null;
          if (fence.scope.kind === "member") {
            try {
              member = openInMemberView(fence, temp, "write");
            } catch (err) {
              fileStream.resume();
              fail(err);
              return;
            }
            if (member === null) {
              fileStream.resume();
              fail(new UploadRefused("Invalid destination", 400, "invalid_destination"));
              return;
            }
            guard.staging(member.real);
          }
          const ws = member === null ? fs.createWriteStream(temp, { flags: "wx" }) : fs.createWriteStream(temp, { fd: member.fd });
          activeWrite = ws;
          // A member's temporary file is taken back by the path its
          // descriptor was judged at; the owner's once this open created it
          // ("wx": never a file that was already there).
          if (member === null) ws.once("open", () => written.push(temp));
          else written.push(member.real);
          staged = { temp: member === null ? temp : member.real, dest: destPath };
          const writePromise = pipeline(fileStream, ws).then(() => {});
          fileWrites.push(writePromise);
          pendingWrites.push(writePromise);
          writePromise.catch(fail);
        });
        // No file part is not an error here and never was: the answer is
        // `ok: true` with an empty name, and callers read it that way.
        busboy.on("finish", () => {
          void Promise.all(fileWrites).then(resolveOnce).catch(fail);
        });
        busboy.on("error", fail);

        const source = Readable.fromWeb(bounded.stream as unknown as import("stream/web").ReadableStream);
        nodeStream = source;
        source.on("error", (err) => {
          fail(bounded.overflowed() ? boundRefusal(guard, guard.lastBound()) : err);
        });
        source.pipe(busboy);
      });
      // The whole part was accepted: only now does it replace the destination
      // — into a limited home under the home's lock, and only if the home
      // still has room for it net of the file the rename really replaces. A
      // refusal there leaves `written` as it is, for the cleanup below.
      if (staged) {
        const landed = await guard.commit(staged.temp, staged.dest, placing);
        if (!landed) throw boundRefusal(guard, "quota");
        written.length = 0;
        if (placing) {
          result.name = path.basename(landed.target);
          result.path = path.join(path.dirname(staged.dest), result.name);
        }
      } else {
        // No file part: nothing landed.
        guard.finish(null);
      }
      return NextResponse.json({ ok: true, name: result.name, path: result.path });
    } catch (err) {
      // A refused upload must not leave a partial file behind: the caller is
      // told nothing landed, and the file it would have replaced is as it was
      // — only the upload's own temporary file goes.
      await Promise.allSettled(pendingWrites);
      // Containment re-established HERE, not trusted from the write: every
      // entry is a fence.resolve() answer, but the check that admitted it governed
      // the write inside the promise, and a guard does not carry across that
      // closure into this catch block — CodeQL's path-injection query says so
      // (js/path-injection, alert 519), and it is right that an unlink should
      // vouch for its own argument. The same resolve-then-prefix shape
      // the fence uses; it never refuses a path that was written.
      for (const p of written) {
        const target = path.resolve(p);
        if (fence.scope.kind === "member") {
          unlinkInMemberView(fence, target);
          continue;
        }
        if (fence.resolve(fence.relOf(target)) !== target) continue;
        try { await fsp.unlink(target); } catch { /* best effort */ }
      }
      // Released only once the write has stopped and its file is gone: until
      // then the upload still counts as writing into that folder.
      guard.finish(null);
      const { status, body } = refusal(err);
      return NextResponse.json(body, { status });
    }
  }

  // JSON action. Anything that is not a plain object carries no action.
  const parsedBody: unknown = await req.json().catch(() => null);
  const body = (parsedBody && typeof parsedBody === "object" ? parsedBody : {}) as Record<string, unknown> & { name?: string; filePath?: string };
  if (body.action === "move") return moveAction(fence, abs, body, limitedUser);
  if (body.action === "zip") return selectionZipTicket(fence, abs, body.paths);
  if (body.action === "mkdir") {
    if (!body.name) return NextResponse.json({ error: "Name required" }, { status: 400 });
    const newDir = fence.resolve(path.join(dir, body.name));
    if (!newDir) return NextResponse.json({ error: "Invalid name" }, { status: 400 });
    if (fs.existsSync(/* turbopackIgnore: true */ newDir)) return NextResponse.json({ error: "Already exists" }, { status: 409 });
    fs.mkdirSync(newDir, { recursive: true });
    return NextResponse.json({ ok: true });
  }

  if (body.action === "resolve") return resolveAction(fence, body.filePath);

  return NextResponse.json({ error: "Unknown action" }, { status: 400 });
}

/**
 * `{ action: "resolve", filePath }` — `relPath` is what the Files app
 * navigates by; the Coding Agent's "Open in Files" asks for a project folder's,
 * absolute as it knows it. A member of staff names paths in their own view only.
 */
function resolveAction(fence: FilesFence, filePath: unknown): NextResponse {
  if (typeof filePath !== "string" || !filePath) return NextResponse.json({ error: "filePath required" }, { status: 400 });
  const resolved = fence.resolve(filePath);
  if (!resolved) return NextResponse.json({ error: "Invalid path" }, { status: 400 });
  return NextResponse.json({ absPath: resolved, relPath: fence.scope.kind === "owner" ? path.relative(fence.scope.base, resolved) : fence.relOf(resolved) });
}

// PUT /setup-api/files?dir=relative/path&name=filename  (`&conflict=`, see uploadPlacing)
// `&version=`: the X-File-Version the file was opened with (TASK-4061). One that
// changed since, or is gone, is refused 409 `changed` with nothing written; `*`
// saves over whatever is there. Either answers the `version` it saved.
// Body: raw binary file (application/octet-stream)
// Streams directly to disk — handles large files without buffering
export async function PUT(req: NextRequest) {
  if (!isSameOriginRequest(req)) {
    return NextResponse.json({ error: "This can only be done from this ClawBox's own pages.", code: "cross_origin" }, { status: 403 });
  }
  const scoped = await filesFenceFor(req);
  if (!scoped.ok) return scoped.response;
  const { fence, limitedUser } = scoped;
  ensureBaseDir(fence);
  const dir = req.nextUrl.searchParams.get("dir") ?? "";
  const name = req.nextUrl.searchParams.get("name");
  if (!name) return NextResponse.json({ error: "Name required" }, { status: 400 });

  if (fence.isVirtualRoot(dir)) return NextResponse.json({ error: "Choose Home or Shared first", code: "virtual_root" }, { status: 400 });
  const abs = fence.resolve(dir);
  if (!abs) return NextResponse.json({ error: "Invalid path" }, { status: 400 });

  const destPath = fence.resolve(path.join(dir, name));
  if (!destPath) return NextResponse.json({ error: "Invalid destination" }, { status: 400 });
  const opened = req.nextUrl.searchParams.get("version");
  // Beside the file itself: `name` may carry folders of its own.
  const placing = uploadPlacing(req, fence, path.join(dir, path.dirname(name)));
  // Said before the bytes are taken in; the commit asks again.
  if (placing?.conflict === "fail" && nameTaken(destPath)) {
    const { status, body } = refusal(new UploadClash(path.basename(destPath)));
    return NextResponse.json(body, { status });
  }
  // The same for an opened file that is gone: its folder may be too, and is not made again for a save that is refused.
  if (opened !== null && opened !== "*" && !fs.existsSync(/* turbopackIgnore: true */ destPath)) {
    const { status, body } = refusal(new UploadClash(path.basename(destPath), "changed"));
    return NextResponse.json(body, { status });
  }

  if (!fs.existsSync(/* turbopackIgnore: true */ abs)) fs.mkdirSync(abs, { recursive: true });

  if (!req.body) return NextResponse.json({ error: "No body" }, { status: 400 });

  // Content-Length is worth believing when it is offered — an honest client
  // is turned away before a byte is read — but it is a courtesy, not a bound:
  // a chunked body declares nothing, and a dishonest one declares whatever
  // gets it past this line. The metered write below is what actually holds,
  // and it measures against the box's reserve, not the raw free space.
  const contentLength = parseInt(req.headers.get("content-length") ?? "0", 10);
  // A user other than the owner is held to their upload limit and — into
  // their own home — their quota as well (src/lib/user-upload-guard.ts).
  const guard = await userUploadGuard({ limitedUser, fence, destPath, disk: uploadBudget(abs) });
  guard.destination(destPath);
  const early = guard.precheck(contentLength);
  if (early) {
    guard.finish(null);
    return NextResponse.json(early.body, { status: early.status });
  }
  const room = uploadRoom(abs);
  if (contentLength > 0 && room !== null && contentLength > room) {
    const avail = formatBytes(room);
    const need = formatBytes(contentLength);
    guard.finish(null);
    return NextResponse.json(
      { error: `Not enough disk space. Need ${need}, only ${avail} available.`, code: "disk_full" },
      { status: 507 },
    );
  }

  const bounded = boundedBody(req.body, { limit: (passed: number) => guard.ceiling(passed), message: DISK_FULL });
  // Written to a temporary file beside the destination and renamed over it
  // only once the whole body has been accepted: a refusal or a failure
  // part-way leaves the file it would replace as it was
  // (src/lib/upload-temp.ts).
  const temp = uploadTempPath(destPath);
  // The temporary file this upload created, by the path it is taken back at;
  // null once it has been renamed into place, or when nothing was created.
  let created = null as string | null;
  let landedName = name;
  let version: string | null = null;
  try {
    const nodeReadable = Readable.fromWeb(bounded.stream as unknown as import("stream/web").ReadableStream);
    let ws: fs.WriteStream;
    if (fence.scope.kind === "member") {
      // Judged again by the descriptor opened, as a member's download is.
      const member = openInMemberView(fence, temp, "write");
      if (member === null) return NextResponse.json({ error: "Invalid destination" }, { status: 400 });
      created = member.real;
      guard.staging(member.real);
      ws = fs.createWriteStream(temp, { fd: member.fd });
    } else {
      // "wx": never a file that was already there.
      ws = fs.createWriteStream(temp, { flags: "wx" });
      ws.once("open", () => { created = temp; });
    }
    await pipeline(nodeReadable, ws);
    // The whole body was accepted: only now does it replace the destination —
    // into a limited home under the home's lock, and only if the home still
    // has room for it net of the file the rename really replaces.
    const landed = await guard.commit(created ?? temp, destPath, placing, opened ?? undefined);
    if (!landed) throw boundRefusal(guard, "quota");
    created = null;
    if (placing) landedName = path.basename(landed.target);
    version = landed.version;
  } catch (err) {
    // The temporary file comes off the disk either way and the destination
    // is untouched; only the STATUS differs, and it is decided by the meter's
    // flag, never by the error's text — the pipeline surfaces the cut-off as
    // a plain rejection indistinguishable from a genuine write error. A
    // member's file goes by the path its descriptor was judged at.
    if (created) discardUploadTemp(fence, created);
    created = null;
    const { status, body } = refusal(bounded.overflowed() ? boundRefusal(guard, guard.lastBound()) : err);
    return NextResponse.json(body, { status });
  } finally {
    // Nothing landed unless the commit said so (it finished the upload then).
    guard.finish(null);
  }
  return NextResponse.json({ ok: true, name: landedName, ...(opened === null ? {} : { version }) });
}
