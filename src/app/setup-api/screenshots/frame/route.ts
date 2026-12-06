export const dynamic = "force-dynamic";

import { NextResponse } from "next/server";
import { readJsonObject } from "@/lib/bounded-json";
import { hasOwnerSession } from "@/lib/owner-session";
import { isSameOriginRequest } from "@/lib/same-origin";
import { MAX_FRAME_PIXELS, MAX_FRAME_SIDE, desktopFramePath } from "@/lib/screenshot/frame-capture";
import { ownOrigin, renderFramePage } from "@/lib/screenshot-frame-render";

/**
 * POST /setup-api/screenshots/frame  { src, width, height, dpr } → image/png
 *
 * The Screenshot app's fallback for a frame that did not draw itself
 * (TASK-3124, src/lib/screenshot/frame-capture.ts): the box's own Chrome
 * renders that frame's page at the frame's size (src/lib/screenshot-frame-render.ts).
 *
 * `src` is a PATH the desktop itself frames — /apps/<id>/…, /app/<id>,
 * /setup-api/webapps?app=<id>…, /setup-api/files/<path>.pdf — and never a URL of
 * its own choosing: anything else, another host included, is a 400 and
 * nothing is loaded. `width` and `height` are the frame's CSS pixels (at most
 * MAX_FRAME_SIDE), `dpr` its scale; the picture keeps the capture's pixel budget.
 *
 * The OWNER's alone (their cookie — not another signed-in ClawBox user, never
 * the MCP bearer) and OUR PAGE's (same origin), as the kiosk picture is: it
 * shows whatever the owner's session can open. No desktop browser, or a page
 * that does not come up in time, is a 503 `{ available: false }`, and the
 * desktop draws the frame's tile; never a 500.
 */

const NO_STORE = { "Cache-Control": "no-store" };
const MAX_BODY_BYTES = 8 * 1024;

function refuse(error: string, code: string, status: number) {
  return NextResponse.json({ error, code }, { status, headers: NO_STORE });
}

function side(value: unknown): number | null {
  return typeof value === "number" && Number.isInteger(value) && value >= 1 && value <= MAX_FRAME_SIDE ? value : null;
}

export async function POST(req: Request) {
  if (!(await hasOwnerSession(req))) {
    return refuse("Only the owner's own session may capture an app's window", "owner_only", 403);
  }
  if (!isSameOriginRequest(req)) {
    return refuse("This request did not come from the ClawBox page", "cross_origin", 403);
  }
  const body = await readJsonObject(req, MAX_BODY_BYTES);
  if (!body.ok) return refuse("Invalid request body", body.reason === "too_long" ? "too_large" : "invalid_body", body.reason === "too_long" ? 413 : 400);
  const { src, width, height, dpr } = body.body;
  // A path, not a URL: "//host/…" and "http://…" name another origin before the shape is even looked at.
  const path = typeof src === "string" && src.startsWith("/") && !src.startsWith("//") ? desktopFramePath(src, ownOrigin()) : null;
  if (!path) return refuse("Only a page the desktop itself frames can be captured", "invalid_src", 400);
  const w = side(width);
  const h = side(height);
  if (!w || !h) return refuse("Invalid frame size", "invalid_size", 400);
  const asked = typeof dpr === "number" && Number.isFinite(dpr) && dpr > 0 ? dpr : 1;
  const scale = Math.min(asked, 4, Math.sqrt(MAX_FRAME_PIXELS / (w * h)));

  const png = await renderFramePage({ path, width: w, height: h, dpr: scale }, req.signal);
  if (!png) return NextResponse.json({ available: false }, { status: 503, headers: NO_STORE });
  return new Response(new Uint8Array(png), { headers: { ...NO_STORE, "Content-Type": "image/png" } });
}
