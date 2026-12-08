import { NextResponse } from "next/server";
import { boundedBody } from "@/lib/bounded-body";
import { requireSession } from "@/lib/route-auth";
import { isSameOriginRequest } from "@/lib/same-origin";
import { MAX_RECORDING_PIECE_BYTES } from "@/lib/screenshot/recording-files";
import { RecordingError, appendRecordingPiece } from "@/lib/screenshot/recording-store";

export const dynamic = "force-dynamic";

// POST /setup-api/screenshots/recordings/upload?id=<upload>&seq=<n> — one
// piece of a recording under way (TASK-2995), the body the bytes themselves.
//
// The browser sends its pieces in order, one at a time, each at most
// MAX_RECORDING_PIECE_BYTES: under the 10 MiB at which Next keeps only the
// first part of a proxied body without failing the request, which is why the
// declared length is REQUIRED and must equal what arrived. Owner-only,
// same-origin.

const NO_STORE = { "cache-control": "no-store" };

function refuse(error: string, code: string, status: number, extra: Record<string, unknown> = {}) {
  return NextResponse.json({ error, code, ...extra }, { status, headers: NO_STORE });
}

async function readPiece(request: Request): Promise<Uint8Array | NextResponse> {
  const declared = Number.parseInt(request.headers.get("content-length") ?? "", 10);
  if (!Number.isFinite(declared) || declared < 0) {
    return refuse("The piece must say how long it is.", "length_required", 411);
  }
  if (declared > MAX_RECORDING_PIECE_BYTES) return refuse("The piece is too large.", "piece_too_large", 413);
  if (!request.body || declared === 0) return refuse("The piece is empty.", "empty", 400);
  const bounded = boundedBody(request.body, { limit: MAX_RECORDING_PIECE_BYTES });
  const chunks: Uint8Array[] = [];
  try {
    const reader = bounded.stream.getReader();
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      chunks.push(value);
    }
  } catch {
    if (bounded.overflowed()) return refuse("The piece is too large.", "piece_too_large", 413);
    return refuse("The piece did not arrive whole.", "incomplete", 400);
  }
  const total = bounded.bytes();
  // A body cut short on its way here must never become part of the recording.
  if (declared !== total) return refuse("The piece did not arrive whole.", "incomplete", 400);
  const bytes = new Uint8Array(total);
  let offset = 0;
  for (const chunk of chunks) {
    bytes.set(chunk, offset);
    offset += chunk.byteLength;
  }
  return bytes;
}

export async function POST(request: Request) {
  const denied = await requireSession(request, { ownerOnly: true });
  if (denied) return denied;
  if (!isSameOriginRequest(request)) return refuse("Cross-origin request refused.", "cross_origin", 403);

  const params = new URL(request.url).searchParams;
  const bytes = await readPiece(request);
  if (bytes instanceof NextResponse) return bytes;
  try {
    const appended = await appendRecordingPiece(params.get("id"), params.get("seq"), bytes);
    return NextResponse.json({ ok: true, ...appended }, { headers: NO_STORE });
  } catch (err) {
    if (err instanceof RecordingError) return refuse(err.message, err.code, err.status, err.extra);
    console.error("[recordings] piece failed:", err instanceof Error ? err.message : err);
    return refuse("The piece could not be saved.", "write_failed", 500);
  }
}
