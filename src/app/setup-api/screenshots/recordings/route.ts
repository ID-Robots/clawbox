import { NextResponse } from "next/server";
import { readJsonObject } from "@/lib/bounded-json";
import { requireSession } from "@/lib/route-auth";
import { isSameOriginRequest } from "@/lib/same-origin";
import {
  MAX_RECORDING_BYTES,
  MAX_RECORDING_MS,
  MAX_RECORDING_PIECE_BYTES,
  RECORDINGS_DIR,
} from "@/lib/screenshot/recording-files";
import {
  RecordingError,
  beginRecording,
  deleteRecording,
  listRecordings,
  sweepAbandonedRecordingsSoon,
} from "@/lib/screenshot/recording-store";

export const dynamic = "force-dynamic";

// /setup-api/screenshots/recordings — the Screenshot app's screen recordings (TASK-2995).
//
//   GET                  the newest recordings in <Files root>/Recordings
//   POST                 open an upload: { name?, container: "webm"|"mp4", audio: "opus"|"aac"|"none" }
//                        → { id, name, maxBytes, maxMs, pieceBytes }
//   DELETE ?name=<file>  remove one
//
// The pieces go to ./upload, the end to ./finish, and a recording is played
// and downloaded through ./file, which answers byte ranges. Owner-only;
// writes are same-origin. An upload whose page went away is finalised later
// by the sweep every GET and POST starts.

const NO_STORE = { "cache-control": "no-store" };
const MAX_START_BODY = 4096;

function refuse(error: string, code: string, status: number) {
  return NextResponse.json({ error, code }, { status, headers: NO_STORE });
}

export async function GET(request: Request) {
  const denied = await requireSession(request, { ownerOnly: true });
  if (denied) return denied;
  sweepAbandonedRecordingsSoon();
  try {
    return NextResponse.json(
      { dir: RECORDINGS_DIR, maxBytes: MAX_RECORDING_BYTES, maxMs: MAX_RECORDING_MS, files: listRecordings() },
      { headers: NO_STORE },
    );
  } catch (err) {
    console.error("[recordings] list failed:", err instanceof Error ? err.message : err);
    return refuse("The recordings could not be listed.", "read_failed", 500);
  }
}

export async function POST(request: Request) {
  const denied = await requireSession(request, { ownerOnly: true });
  if (denied) return denied;
  if (!isSameOriginRequest(request)) return refuse("Cross-origin request refused.", "cross_origin", 403);

  // Metered: the cap counts bytes as they arrive, before any of it is buffered.
  const read = await readJsonObject(request, MAX_START_BODY);
  if (!read.ok) {
    return read.reason === "too_long"
      ? refuse("The request is too large.", "invalid_body", 400)
      : refuse("Say which container and audio the recording uses.", "invalid_body", 400);
  }
  const body = read.body;
  sweepAbandonedRecordingsSoon();
  try {
    const began = beginRecording({ name: body.name, container: body.container, audio: body.audio });
    return NextResponse.json(
      {
        ok: true,
        ...began,
        maxBytes: MAX_RECORDING_BYTES,
        maxMs: MAX_RECORDING_MS,
        pieceBytes: MAX_RECORDING_PIECE_BYTES,
      },
      { status: 201, headers: NO_STORE },
    );
  } catch (err) {
    if (err instanceof RecordingError) return refuse(err.message, err.code, err.status);
    console.error("[recordings] start failed:", err instanceof Error ? err.message : err);
    return refuse("The recording could not be started.", "write_failed", 500);
  }
}

export async function DELETE(request: Request) {
  const denied = await requireSession(request, { ownerOnly: true });
  if (denied) return denied;
  if (!isSameOriginRequest(request)) return refuse("Cross-origin request refused.", "cross_origin", 403);

  const name = new URL(request.url).searchParams.get("name");
  try {
    deleteRecording(name);
    return NextResponse.json({ ok: true }, { headers: NO_STORE });
  } catch (err) {
    if (err instanceof RecordingError) return refuse(err.message, err.code, err.status);
    console.error("[recordings] delete failed:", err instanceof Error ? err.message : err);
    return refuse("The recording could not be deleted.", "delete_failed", 500);
  }
}
