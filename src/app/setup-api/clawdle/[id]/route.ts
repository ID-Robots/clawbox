import { NextResponse } from "next/server";
import { requireSession } from "@/lib/route-auth";
import { isSameOriginRequest } from "@/lib/same-origin";
import { NO_STORE, canvasIdOf, crossOrigin, failure, noSuchCanvas } from "@/lib/clawdle/route-helpers";
import { deleteCanvas, readCanvas } from "@/lib/clawdle/store";

export const dynamic = "force-dynamic";

// /setup-api/clawdle/<id> — one canvas; `current` names the current one.
//
//   GET     {doc, canUndo, canRedo, createdAt, updatedAt, presented}
//   DELETE  {ok, current} — its files go; open streams get `deleted`

type Ctx = { params: Promise<{ id: string }> };

export async function GET(request: Request, ctx: Ctx) {
  const denied = await requireSession(request);
  if (denied) return denied;
  try {
    const id = await canvasIdOf(ctx);
    const view = id ? await readCanvas(id) : null;
    if (!view) return noSuchCanvas();
    return NextResponse.json(view, { headers: NO_STORE });
  } catch (err) {
    return failure(err, "read");
  }
}

export async function DELETE(request: Request, ctx: Ctx) {
  const denied = await requireSession(request);
  if (denied) return denied;
  if (!isSameOriginRequest(request)) return crossOrigin();
  try {
    const id = await canvasIdOf(ctx);
    if (!id) return noSuchCanvas();
    const { current } = await deleteCanvas(id);
    return NextResponse.json({ ok: true, current }, { headers: NO_STORE });
  } catch (err) {
    return failure(err, "delete");
  }
}
