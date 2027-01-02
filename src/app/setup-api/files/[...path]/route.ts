import { NextRequest, NextResponse } from "next/server";
import fs from "fs";
import path from "@/lib/runtime-path";
import { Readable } from "stream";
import { isProtectedContainer, isProtectedFilePath } from "@/lib/file-guard";
import { openInMemberView, type FilesFence } from "@/lib/files-scope";
import { filesFenceFor } from "@/lib/files-scope-server";
import { summarizeFolderForZip, zipFolderStream } from "@/lib/zip-stream";
import { contentDisposition } from "@/lib/content-disposition";
import { memberHomeChanged, noteLanded, uploadWritingUnder } from "@/lib/user-upload-guard";
import { isSameOriginRequest } from "@/lib/same-origin";
import { VERSIONED_MAX_BYTES, contentVersion } from "@/lib/upload-temp";

export const dynamic = "force-dynamic";

// Translate a Node fs error into a clean HTTP response without echoing the raw
// error string (which leaks absolute paths / syscall names).
function fsErrorResponse(err: unknown, fallback: string): NextResponse {
  const code = (err as NodeJS.ErrnoException)?.code;
  if (code === "EACCES" || code === "EPERM") {
    return NextResponse.json({ error: "Permission denied" }, { status: 403 });
  }
  if (code === "ENOENT") {
    return NextResponse.json({ error: "Not found" }, { status: 404 });
  }
  return NextResponse.json({ error: fallback }, { status: 500 });
}

// Same idea for mutations (rename/delete). ENOENT/EXDEV are client-side
// mistakes (gone underneath us / cross-device rename) → 400, not 404/500.
function mutationErrorResponse(err: unknown, fallback: string): NextResponse {
  const code = (err as NodeJS.ErrnoException)?.code;
  if (code === "EACCES" || code === "EPERM") {
    return NextResponse.json({ error: "Permission denied" }, { status: 403 });
  }
  if (code === "ENOENT" || code === "EXDEV") {
    return NextResponse.json({ error: fallback }, { status: 400 });
  }
  return NextResponse.json({ error: fallback }, { status: 500 });
}

const MIME_TYPES: Record<string, string> = {
  jpg: 'image/jpeg', jpeg: 'image/jpeg', png: 'image/png', gif: 'image/gif',
  webp: 'image/webp', svg: 'image/svg+xml', bmp: 'image/bmp', ico: 'image/x-icon',
  pdf: 'application/pdf', txt: 'text/plain', html: 'text/html', css: 'text/css',
  js: 'text/javascript', json: 'application/json', md: 'text/markdown',
  mp4: 'video/mp4', webm: 'video/webm', mp3: 'audio/mpeg', wav: 'audio/wav',
  // Without its own type a phone saves an .apk as .bin and will not install it.
  apk: 'application/vnd.android.package-archive', zip: 'application/zip',
};

// The rename and delete handlers' answer for a directory that HOLDS the box's
// own state — the data directory and its ancestors, the browse root, the
// parent of a credential store. `safePath` keeps such a directory openable so
// its public subtrees can be listed; moving or removing it is a different
// question (see `isProtectedContainer`). The folder is visible in the listing,
// so there is nothing to hide: the error says what it is and carries a code
// the Files app can key on, instead of the "Invalid path" a secret gets.
function protectedContainerResponse(): NextResponse {
  return NextResponse.json(
    {
      error: "This folder holds the box's own state and cannot be moved or deleted here",
      code: "protected_container",
    },
    { status: 400 },
  );
}

/**
 * The path a request names, through the caller's fence (src/lib/files-scope.ts):
 * the owner's browse root with its secret stores carved out, or — for a member
 * of staff on an organisation box — their own home and the shared folder only,
 * a link that leads out of them refused like a path that does not exist.
 */
function safePath(fence: FilesFence, segments: string[]): string | null {
  const abs = fence.resolve(segments.join("/"));
  return abs && fence.allows(abs) ? abs : null;
}

type Params = { params: Promise<{ path: string[] }> };

/**
 * A folder as one ZIP (`?zip=1`), streamed as it is read — see
 * src/lib/zip-stream.ts for what goes in. `&check=1` answers what the archive
 * would hold instead of the archive, so the Files app can tell the owner "too
 * many files" before a download starts rather than leave a failed one in the
 * browser's download list.
 */
async function folderZipResponse(fence: FilesFence, abs: string, checkOnly: boolean): Promise<NextResponse> {
  let summary;
  if (checkOnly) {
    try {
      summary = await summarizeFolderForZip(abs, undefined, fence.allows);
    } catch (err) {
      return fsErrorResponse(err, "Failed to read folder");
    }
    const body = { name: `${path.basename(abs)}.zip`, ...summary };
    if (summary.tooMany) {
      return NextResponse.json(
        { ...body, error: `This folder holds more than ${summary.limit} files and folders — too many for one ZIP`, code: "too_many_entries" },
        { status: 413 },
      );
    }
    return NextResponse.json(body);
  }
  const name = path.basename(abs);
  const stream = zipFolderStream(abs, name, { allowed: fence.allows });
  // A walk or read that fails part-way ends the response with an error, which
  // the browser shows as a failed download — never a ZIP that unzips wrong.
  stream.on("error", (err) => console.error("[files] ZIP download stopped:", err instanceof Error ? err.message : err));
  return new NextResponse(Readable.toWeb(stream) as unknown as ReadableStream, {
    headers: {
      "Content-Disposition": contentDisposition("attachment", `${name}.zip`),
      "Content-Type": "application/zip",
      "Cache-Control": "no-store",
      "X-Content-Type-Options": "nosniff",
    },
  });
}

// GET /setup-api/files/[...path] — download file; a folder with ?zip=1
export async function GET(req: NextRequest, { params }: Params) {
  const scoped = await filesFenceFor(req);
  if (!scoped.ok) return scoped.response;
  const { fence } = scoped;
  const { path: segments } = await params;
  const abs = safePath(fence, segments);
  if (!abs) return NextResponse.json({ error: "Invalid path" }, { status: 400 });

  let stat: fs.Stats;
  try {
    stat = fs.statSync(/* turbopackIgnore: true */ abs);
  } catch (err) {
    return fsErrorResponse(err, "Failed to read file");
  }
  if (stat.isDirectory()) {
    const query = req.nextUrl.searchParams;
    if (query.get("zip") === "1") return folderZipResponse(fence, abs, query.get("check") === "1");
    return NextResponse.json({ error: "Is a directory", code: "is_directory" }, { status: 400 });
  }

  // Stream the file instead of buffering the whole thing into RAM — a
  // multi-hundred-MB download must not OOM the Jetson.
  let nodeStream: fs.ReadStream | null = null;
  // A file an editor can hold is read whole, so that the version a save names
  // it by (TASK-4061) is that of the very bytes sent.
  let bytes: Buffer | null = null;
  try {
    if (fence.scope.kind === "member") {
      // A member's file is judged again by the descriptor actually opened
      // (src/lib/files-scope.ts): a link swapped in after the check above
      // does not carry the read out of their view.
      const opened = openInMemberView(fence, abs, "read");
      if (opened === null) return NextResponse.json({ error: "Invalid path" }, { status: 400 });
      const { fd } = opened;
      stat = fs.fstatSync(fd);
      if (!stat.isFile()) {
        fs.closeSync(fd);
        return NextResponse.json({ error: "Invalid path" }, { status: 400 });
      }
      if (stat.size <= VERSIONED_MAX_BYTES) {
        try { bytes = fs.readFileSync(fd); } finally { fs.closeSync(fd); }
      } else nodeStream = fs.createReadStream(/* turbopackIgnore: true */ abs, { fd });
    } else {
      const small = stat.isFile() && stat.size <= VERSIONED_MAX_BYTES ? await fs.promises.open(/* turbopackIgnore: true */ abs) : null;
      try {
        // Asked again of the file that was opened: another may have taken the name since.
        if (small) stat = await small.stat();
        if (small && stat.size <= VERSIONED_MAX_BYTES) bytes = await small.readFile();
      } finally { await small?.close(); }
      if (!bytes) nodeStream = fs.createReadStream(/* turbopackIgnore: true */ abs);
    }
  } catch (err) {
    return fsErrorResponse(err, "Failed to read file");
  }

  const filename = path.basename(abs);
  const ext = filename.split('.').pop()?.toLowerCase() || '';
  const contentType = MIME_TYPES[ext] || 'application/octet-stream';
  const isInline = (contentType.startsWith('image/') && contentType !== 'image/svg+xml') || contentType === 'application/pdf';
  const disposition = contentDisposition(isInline ? "inline" : "attachment", filename);
  const body = bytes ? new Uint8Array(bytes) : Readable.toWeb(nodeStream!) as unknown as ReadableStream;
  return new NextResponse(body, {
    headers: {
      "Content-Disposition": disposition,
      "Content-Type": contentType,
      "Content-Length": String(bytes ? bytes.length : stat.size),
      ...(bytes ? { "X-File-Version": contentVersion(bytes) } : {}),
    },
  });
}

// PUT /setup-api/files/[...path] — rename/move
// Body: { newName: string }  (renames within same directory)
export async function PUT(req: NextRequest, { params }: Params) {
  if (!isSameOriginRequest(req)) {
    return NextResponse.json({ error: "This can only be done from this ClawBox's own pages.", code: "cross_origin" }, { status: 403 });
  }
  const scoped = await filesFenceFor(req);
  if (!scoped.ok) return scoped.response;
  const { fence } = scoped;
  const { path: segments } = await params;
  const abs = safePath(fence, segments);
  if (!abs) return NextResponse.json({ error: "Invalid path" }, { status: 400 });
  // Before the existence check: `data` is renamable precisely because it is
  // there and `safePath` lets it through. A member's Home and Shared are
  // their view's roots: never renamed.
  if (fence.isRoot(abs) || isProtectedContainer(abs)) return protectedContainerResponse();
  if (!fs.existsSync(/* turbopackIgnore: true */ abs)) return NextResponse.json({ error: "Not found" }, { status: 404 });

  // `.catch` covers a body that is not JSON at all; this covers one that IS —
  // a request whose body is literally `null` parses to `null`, and reading
  // `.newName` off it threw a TypeError, so the Files app got a 500 where the
  // 400 below is the answer. Anything that is not a plain object carries no
  // `newName` either, so they all take the same road.
  const parsed: unknown = await req.json().catch(() => null);
  const body = parsed && typeof parsed === "object" ? (parsed as Record<string, unknown>) : {};
  const newName: unknown = body.newName;
  if (typeof newName !== "string" || !newName) return NextResponse.json({ error: "newName required" }, { status: 400 });

  // A rename is a NAME, not a move. `../escape.txt` resolves to a path that is
  // still inside the browse root, so the containment check below waved it
  // through: the app answered "Renamed" and the file left the folder the owner
  // was looking at with nothing on screen to say where it went. The fence is
  // here because the route is the fence — the app is not its only caller.
  if (newName !== path.basename(newName) || newName === "." || newName === "..") {
    return NextResponse.json({ error: "Invalid destination" }, { status: 400 });
  }

  const parentDir = path.dirname(abs);
  const newAbs = path.resolve(parentDir, newName);
  // The new name lands beside the old one, so it must still be inside the
  // caller's view (the owner's browse root, or the member's root it is in).
  if (fence.resolve(fence.relOf(newAbs)) !== newAbs) {
    return NextResponse.json({ error: "Invalid destination" }, { status: 400 });
  }
  // Don't let a rename create/clobber a secret store name either.
  if (isProtectedFilePath(newAbs)) {
    return NextResponse.json({ error: "Invalid destination" }, { status: 400 });
  }
  // Nor take the data directory's own path: `data-copy` → `data` after a
  // restart has recreated it is a 409, but before it has, the rename would put
  // a folder of the owner's choosing where the box keeps its state.
  if (isProtectedContainer(newAbs)) return protectedContainerResponse();
  if (fs.existsSync(newAbs)) return NextResponse.json({ error: "Already exists" }, { status: 409 });
  // Not while an upload is writing into it: the upload's temporary file sits
  // beside its destination (src/lib/upload-temp.ts) and is renamed into place
  // at the end, which a folder renamed from under it would make impossible —
  // and its cleanup too. Asked right before the (synchronous) rename.
  if (uploadWritingUnder(abs)) {
    return NextResponse.json(
      { error: "This is still being uploaded to. Rename it once the upload has finished.", code: "upload_in_progress" },
      { status: 409 },
    );
  }

  try {
    fs.renameSync(abs, newAbs);
  } catch (err) {
    return mutationErrorResponse(err, "Failed to rename");
  }
  // Something now answers to the new name: a move into a member's home that
  // measured a folder of that name (or around it) measures again (TASK-2663).
  noteLanded(newAbs);
  return NextResponse.json({ ok: true });
}

// DELETE /setup-api/files/[...path] — delete file or directory
export async function DELETE(req: NextRequest, { params }: Params) {
  if (!isSameOriginRequest(req)) {
    return NextResponse.json({ error: "This can only be done from this ClawBox's own pages.", code: "cross_origin" }, { status: 403 });
  }
  const scoped = await filesFenceFor(req);
  if (!scoped.ok) return scoped.response;
  const { fence } = scoped;
  const { path: segments } = await params;
  const abs = safePath(fence, segments);
  if (!abs) return NextResponse.json({ error: "Invalid path" }, { status: 400 });
  // `rmSync(…, { recursive: true })` on the data directory removes the config,
  // the session secret and every token in one request; on the browse root it
  // removes the home. Neither is a file-manager gesture — nor is removing a
  // member's whole home or the shared folder.
  if (fence.isRoot(abs) || isProtectedContainer(abs)) return protectedContainerResponse();
  if (!fs.existsSync(/* turbopackIgnore: true */ abs)) return NextResponse.json({ error: "Not found" }, { status: 404 });

  const stat = fs.statSync(/* turbopackIgnore: true */ abs);
  try {
    if (stat.isDirectory()) {
      fs.rmSync(abs, { recursive: true, force: true });
    } else {
      fs.unlinkSync(abs);
    }
  } catch (err) {
    memberHomeChanged(fence);
    return mutationErrorResponse(err, "Failed to delete");
  }
  // A member's home just got smaller: their quota is measured again.
  memberHomeChanged(fence);
  return NextResponse.json({ ok: true });
}
