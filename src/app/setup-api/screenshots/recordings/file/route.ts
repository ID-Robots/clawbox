import fs from "fs";
import { Readable } from "stream";
import { NextResponse } from "next/server";
import { requireSession } from "@/lib/route-auth";
import { parseByteRange, recordingContentType } from "@/lib/screenshot/recording-files";
import { RecordingError, openRecording } from "@/lib/screenshot/recording-store";

export const dynamic = "force-dynamic";

// GET /setup-api/screenshots/recordings/file?name=<file>[&download=1] — one
// finished recording, for the app's player and its Download (TASK-2995).
//
// It answers byte ranges (206 + Content-Range), which the Files route does
// not: a `<video>` seeks by asking for a range, and served without one its
// scrubber does not move. Streamed, never buffered. Owner-only.

const NO_STORE = { "cache-control": "no-store" };

function refuse(error: string, code: string, status: number) {
  return NextResponse.json({ error, code }, { status, headers: NO_STORE });
}

function resolve(request: Request) {
  const params = new URL(request.url).searchParams;
  try {
    const file = openRecording(params.get("name"));
    const headers: Record<string, string> = {
      "Content-Type": recordingContentType(file.container),
      "Accept-Ranges": "bytes",
      "Cache-Control": "no-store",
      "X-Content-Type-Options": "nosniff",
      "Last-Modified": new Date(file.modified).toUTCString(),
      // The name is rebuilt from letters, digits, `_`, `-` and one dot: nothing to escape.
      "Content-Disposition": `${params.get("download") === "1" ? "attachment" : "inline"}; filename="${file.name}"`,
    };
    return { file, headers };
  } catch (err) {
    if (err instanceof RecordingError) return refuse(err.message, err.code, err.status);
    console.error("[recordings] read failed:", err instanceof Error ? err.message : err);
    return refuse("The recording could not be read.", "read_failed", 500);
  }
}

export async function HEAD(request: Request) {
  const denied = await requireSession(request, { ownerOnly: true });
  if (denied) return denied;
  const resolved = resolve(request);
  if (resolved instanceof NextResponse) return new NextResponse(null, { status: resolved.status, headers: NO_STORE });
  return new NextResponse(null, { headers: { ...resolved.headers, "Content-Length": String(resolved.file.size) } });
}

export async function GET(request: Request) {
  const denied = await requireSession(request, { ownerOnly: true });
  if (denied) return denied;
  const resolved = resolve(request);
  if (resolved instanceof NextResponse) return resolved;
  const { file, headers } = resolved;
  const range = parseByteRange(request.headers.get("range"), file.size);
  try {
    if (range) {
      const partial = Readable.toWeb(fs.createReadStream(file.path, { start: range.start, end: range.end })) as unknown as ReadableStream;
      return new NextResponse(partial, {
        status: 206,
        headers: {
          ...headers,
          "Content-Length": String(range.end - range.start + 1),
          "Content-Range": `bytes ${range.start}-${range.end}/${file.size}`,
        },
      });
    }
    const body = Readable.toWeb(fs.createReadStream(file.path)) as unknown as ReadableStream;
    return new NextResponse(body, { headers: { ...headers, "Content-Length": String(file.size) } });
  } catch (err) {
    console.error("[recordings] read failed:", err instanceof Error ? err.message : err);
    return refuse("The recording could not be read.", "read_failed", 500);
  }
}
