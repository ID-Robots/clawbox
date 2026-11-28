import { NextResponse } from "next/server";
import { readJsonObject } from "@/lib/bounded-json";
import { requireSession } from "@/lib/route-auth";
import { isSameOriginRequest } from "@/lib/same-origin";
import { safeObjectId } from "@/lib/clawdle/model";
import { NO_STORE, actorOf, canvasIdOf, crossOrigin, failure, noSuchCanvas, refuse } from "@/lib/clawdle/route-helpers";
import { applyCanvasOps } from "@/lib/clawdle/store";

export const dynamic = "force-dynamic";

// POST /setup-api/clawdle/<id>/ops {ops, clientId?} — the ONE way a canvas
// changes, for the owner's window, the agent and undo alike (the ops:
// src/lib/clawdle/model.ts).
//
//   200 {rev, applied, canUndo, canRedo}   every op applied, persisted, and
//       published on the canvas's stream as one `op` frame each, in order
//   4xx {error, code, index?}              none of them applied; `index` is
//       the op that was refused
//
// The actor on each frame is decided here (the bearer is the agent, a
// person's session the owner); `clientId` is only echoed, so a client can
// tell its own frames from everyone else's.

const MAX_BODY_BYTES = 2 * 1024 * 1024;

export async function POST(request: Request, ctx: { params: Promise<{ id: string }> }) {
  const denied = await requireSession(request);
  if (denied) return denied;
  if (!isSameOriginRequest(request)) return crossOrigin();

  const read = await readJsonObject(request, MAX_BODY_BYTES);
  if (!read.ok) {
    return read.reason === "too_long"
      ? refuse("Too many ops in one call.", "too_large", 413)
      : refuse("The body must be a JSON object {ops, clientId?}.", "invalid_body", 400);
  }
  const { ops, clientId: rawClientId } = read.body;
  const clientId = rawClientId === undefined || rawClientId === null ? null : safeObjectId(rawClientId);
  if (rawClientId !== undefined && rawClientId !== null && !clientId) {
    return refuse("clientId must be 1-64 characters of A-Z, a-z, 0-9, _ and -.", "bad_client_id", 400);
  }
  try {
    const id = await canvasIdOf(ctx);
    if (!id) return noSuchCanvas();
    const { rev, applied, view } = await applyCanvasOps(id, ops, actorOf(request), clientId);
    return NextResponse.json({ rev, applied, canUndo: view.canUndo, canRedo: view.canRedo }, { headers: NO_STORE });
  } catch (err) {
    return failure(err, "ops");
  }
}
