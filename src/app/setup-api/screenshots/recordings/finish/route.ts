import { NextResponse } from "next/server";
import { requireSession } from "@/lib/route-auth";
import { isSameOriginRequest } from "@/lib/same-origin";
import { recordingRelPath } from "@/lib/screenshot/recording-files";
import { RecordingError, finishRecording } from "@/lib/screenshot/recording-store";

export const dynamic = "force-dynamic";

// POST /setup-api/screenshots/recordings/finish?id=<upload> — the end of a
// recording (TASK-2995): whatever has arrived is finalised on the box (ffmpeg,
// the video copied, never re-encoded) and moved into the Recordings folder.
// Sent on every way a recording ends — Stop, a closed share, a limit, an
// error — and as a keepalive request when the page goes away. An upload with
// nothing in it is removed: `{ ok: true, empty: true }`. Owner-only,
// same-origin; no body.

const NO_STORE = { "cache-control": "no-store" };

function refuse(error: string, code: string, status: number) {
  return NextResponse.json({ error, code }, { status, headers: NO_STORE });
}

export async function POST(request: Request) {
  const denied = await requireSession(request, { ownerOnly: true });
  if (denied) return denied;
  if (!isSameOriginRequest(request)) return refuse("Cross-origin request refused.", "cross_origin", 403);

  const id = new URL(request.url).searchParams.get("id");
  try {
    const finished = await finishRecording(id);
    if ("empty" in finished) return NextResponse.json({ ok: true, empty: true }, { headers: NO_STORE });
    return NextResponse.json({ ok: true, ...finished, path: recordingRelPath(finished.name) }, { headers: NO_STORE });
  } catch (err) {
    if (err instanceof RecordingError) return refuse(err.message, err.code, err.status);
    console.error("[recordings] finish failed:", err instanceof Error ? err.message : err);
    return refuse("The recording could not be saved.", "write_failed", 500);
  }
}
