import { NextResponse } from "next/server";
import { readJsonObject } from "@/lib/bounded-json";
import { requireSession } from "@/lib/route-auth";
import { isSameOriginRequest } from "@/lib/same-origin";
import { MAX_CANVAS_SIDE, MAX_TITLE_LENGTH, cleanSide, cleanTitle } from "@/lib/clawdle/model";
import { NO_STORE, crossOrigin, failure, refuse } from "@/lib/clawdle/route-helpers";
import { createCanvas, listCanvases } from "@/lib/clawdle/store";

export const dynamic = "force-dynamic";

// /setup-api/clawdle — the shared canvases (TASK-2881, src/lib/clawdle/).
//
//   GET    {current, canvases: [{id, title, rev, updatedAt, presented}]}
//          newest first; a box with none gets a blank canvas on this read
//   POST   {title?, width?, height?} → 201 {doc, canUndo, canRedo, …}
//          a blank white canvas, which becomes current
//
// Any signed-in person or the agent's MCP bearer (plain requireSession —
// ownerOnly would answer the bearer 403); writes are same-origin.

const MAX_BODY_BYTES = 4096;

export async function GET(request: Request) {
  const denied = await requireSession(request);
  if (denied) return denied;
  try {
    return NextResponse.json(await listCanvases(), { headers: NO_STORE });
  } catch (err) {
    return failure(err, "list");
  }
}

export async function POST(request: Request) {
  const denied = await requireSession(request);
  if (denied) return denied;
  if (!isSameOriginRequest(request)) return crossOrigin();

  let body: Record<string, unknown> = {};
  if (request.body && request.headers.get("content-length") !== "0") {
    const read = await readJsonObject(request, MAX_BODY_BYTES);
    if (!read.ok) {
      return read.reason === "too_long"
        ? refuse("That request body is too large.", "too_large", 413)
        : refuse("The body must be a JSON object.", "invalid_body", 400);
    }
    body = read.body;
  }
  const opts: { title?: string; width?: number; height?: number } = {};
  if (body.title !== undefined) {
    const title = cleanTitle(body.title);
    if (!title) return refuse(`title must be 1-${MAX_TITLE_LENGTH} characters.`, "bad_title", 400);
    opts.title = title;
  }
  for (const side of ["width", "height"] as const) {
    if (body[side] === undefined) continue;
    const value = cleanSide(body[side]);
    if (value === null) return refuse(`${side} must be 1-${MAX_CANVAS_SIDE} pixels.`, "bad_size", 400);
    opts[side] = value;
  }
  try {
    return NextResponse.json(await createCanvas(opts), { status: 201, headers: NO_STORE });
  } catch (err) {
    return failure(err, "create");
  }
}
