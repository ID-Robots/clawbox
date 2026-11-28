import { requireSession } from "@/lib/route-auth";
import { canvasIdOf, failure, noSuchCanvas } from "@/lib/clawdle/route-helpers";
import { renderSnapshot, snapshotEdge } from "@/lib/clawdle/snapshot";
import { readAsset, readCanvas } from "@/lib/clawdle/store";

export const dynamic = "force-dynamic";

// GET /setup-api/clawdle/<id>/snapshot?max=<edge> — the canvas as a PNG,
// drawn here with no desktop open: at most `max` pixels on its longer side
// (default 1024, 32–2048, never enlarged) and at most 700,000 bytes. The
// rev it shows is in `x-clawdle-rev`. 503 `renderer_unavailable` when sharp
// cannot load on this box.

export async function GET(request: Request, ctx: { params: Promise<{ id: string }> }) {
  const denied = await requireSession(request);
  if (denied) return denied;
  try {
    const id = await canvasIdOf(ctx);
    const view = id ? await readCanvas(id) : null;
    if (!id || !view) return noSuchCanvas();
    const edge = snapshotEdge(new URL(request.url).searchParams.get("max"));
    const png = await renderSnapshot(view.doc, async (asset) => (await readAsset(id, asset))?.bytes ?? null, edge);
    return new Response(new Uint8Array(png), {
      headers: {
        "content-type": "image/png",
        "content-length": String(png.length),
        "cache-control": "no-store",
        "x-clawdle-rev": String(view.doc.rev),
      },
    });
  } catch (err) {
    return failure(err, "snapshot");
  }
}
