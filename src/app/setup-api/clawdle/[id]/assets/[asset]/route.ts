import { requireSession } from "@/lib/route-auth";
import { canvasIdOf, failure, noSuchCanvas, refuse } from "@/lib/clawdle/route-helpers";
import { readAsset } from "@/lib/clawdle/store";

export const dynamic = "force-dynamic";

// GET /setup-api/clawdle/<id>/assets/<asset> — the bytes of one picture, as
// the type its signature was stored as (an asset id is rebuilt from its
// alphabet before it reaches a path; see model.ts safeAssetId).

export async function GET(request: Request, ctx: { params: Promise<{ id: string; asset: string }> }) {
  const denied = await requireSession(request);
  if (denied) return denied;
  try {
    const id = await canvasIdOf(ctx);
    if (!id) return noSuchCanvas();
    const found = await readAsset(id, (await ctx.params).asset);
    if (!found) return refuse("No such picture on this canvas.", "not_found", 404);
    return new Response(new Uint8Array(found.bytes), {
      headers: {
        "content-type": found.mime,
        "content-length": String(found.bytes.length),
        "cache-control": "no-store",
        "x-content-type-options": "nosniff",
      },
    });
  } catch (err) {
    return failure(err, "asset read");
  }
}
