import { NextResponse } from "next/server";
import { requireSession } from "@/lib/route-auth";
import { isSameOriginRequest } from "@/lib/same-origin";
import { NO_STORE, canvasIdOf, crossOrigin, failure, noSuchCanvas, readRawBody } from "@/lib/clawdle/route-helpers";
import { MAX_ASSET_BYTES, imageSize, saveAsset } from "@/lib/clawdle/store";

export const dynamic = "force-dynamic";

// POST /setup-api/clawdle/<id>/assets — the body is the picture itself (PNG,
// JPEG or WebP, judged by its signature, at most MAX_ASSET_BYTES).
//
//   201 {asset, bytes, mime, width, height}   width/height null when unknown
//
// Storing it changes nothing on the canvas: an `add` of {type: "image",
// asset, rect} through the ops route puts it there.

export async function POST(request: Request, ctx: { params: Promise<{ id: string }> }) {
  const denied = await requireSession(request);
  if (denied) return denied;
  if (!isSameOriginRequest(request)) return crossOrigin();
  try {
    const id = await canvasIdOf(ctx);
    if (!id) return noSuchCanvas();
    const bytes = await readRawBody(request, MAX_ASSET_BYTES);
    if (bytes instanceof NextResponse) return bytes;
    const saved = await saveAsset(id, bytes);
    const size = await imageSize(bytes);
    return NextResponse.json(
      { ...saved, width: size?.width ?? null, height: size?.height ?? null },
      { status: 201, headers: NO_STORE },
    );
  } catch (err) {
    return failure(err, "asset upload");
  }
}
