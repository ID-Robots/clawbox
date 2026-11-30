import { NextResponse } from "next/server";
import { readJsonObject } from "@/lib/bounded-json";
import { requireSession } from "@/lib/route-auth";
import { isSameOriginRequest } from "@/lib/same-origin";
import { ClawaiImageError, generateClawaiImageBytes } from "@/lib/harness/clawai-images";
import { GenerationSlotBusy, withGenerationSlot } from "@/lib/webapp-icon";
import { applyOps, safeObjectId, type Rect } from "@/lib/clawdle/model";
import { NO_STORE, actorOf, canvasIdOf, crossOrigin, failure, noSuchCanvas, refuse } from "@/lib/clawdle/route-helpers";
import { applyCanvasOps, imageSize, readCanvas, saveAsset } from "@/lib/clawdle/store";

export const dynamic = "force-dynamic";

// POST /setup-api/clawdle/<id>/generate {prompt, rect?, clientId?} — a
// picture from ClawBox AI's image model, stored as an asset of this canvas
// and placed on it by an `add` through the same ops path as everything else
// (so it is one undo step and one `op` frame on the stream).
//
//   200 {asset, object, rev}
//   the image module's own status and sentence on a refusal (not linked,
//   allowance spent, local-only lock, timeout …), with a code beside it;
//   429 `busy` when the box is already drawing as many as it queues
//
// `rect` (page pixels) is where it goes; without one it is fitted, centred,
// into 60% of the page.

const MAX_BODY_BYTES = 8192;
const MAX_PROMPT_CHARS = 2_000;
/** As the coding-agent media route: a request waits behind at most this many. */
const MAX_WAITING_PICTURES = 2;
const PLACEHOLDER_ASSET = `${"0".repeat(32)}.png`;

function reasonFor(status: number): string {
  if (status === 429) return "allowance";
  if (status === 503) return "not_linked";
  if (status === 504) return "timeout";
  return "upstream";
}

/** Fitted inside 60% of the page, centred, keeping the picture's shape. */
function defaultRect(page: { width: number; height: number }, size: { width: number; height: number }): Rect {
  const scale = Math.min((page.width * 0.6) / size.width, (page.height * 0.6) / size.height);
  const width = Math.max(1, Math.round(size.width * scale));
  const height = Math.max(1, Math.round(size.height * scale));
  return { x: Math.round((page.width - width) / 2), y: Math.round((page.height - height) / 2), width, height };
}

export async function POST(request: Request, ctx: { params: Promise<{ id: string }> }) {
  const denied = await requireSession(request);
  if (denied) return denied;
  if (!isSameOriginRequest(request)) return crossOrigin();

  const read = await readJsonObject(request, MAX_BODY_BYTES);
  if (!read.ok) {
    return read.reason === "too_long"
      ? refuse("That request body is too large.", "too_large", 413)
      : refuse("The body must be a JSON object {prompt, rect?}.", "invalid_body", 400);
  }
  const prompt = typeof read.body.prompt === "string" ? read.body.prompt.trim() : "";
  if (!prompt) return refuse("Say what the picture should show.", "bad_prompt", 400);
  if (prompt.length > MAX_PROMPT_CHARS) return refuse(`The prompt is longer than ${MAX_PROMPT_CHARS} characters.`, "bad_prompt", 400);
  const clientId = safeObjectId(read.body.clientId);

  try {
    const id = await canvasIdOf(ctx);
    const view = id ? await readCanvas(id) : null;
    if (!id || !view) return noSuchCanvas();
    const asked = read.body.rect;
    // Checked BEFORE a picture is paid for, by the same rules the add will meet
    // (a full canvas refuses any add): without a rect, a stand-in one.
    const dry = applyOps(view.doc, [{
      op: "add",
      object: { type: "image", asset: PLACEHOLDER_ASSET, rect: asked === undefined ? { x: 0, y: 0, width: 1, height: 1 } : asked },
    }]);
    if (!dry.ok) return refuse(dry.error, dry.code, dry.status);

    let bytes: Buffer;
    try {
      bytes = (await withGenerationSlot(() => generateClawaiImageBytes(prompt), {
        maxWaiting: MAX_WAITING_PICTURES,
        priority: "request",
      })).bytes;
    } catch (err) {
      if (err instanceof GenerationSlotBusy) {
        return refuse("This ClawBox is already drawing as many pictures as it can queue. Try again in a minute.", "busy", 429);
      }
      if (err instanceof ClawaiImageError) {
        const code = (err as ClawaiImageError & { code?: unknown }).code;
        return refuse(err.message, typeof code === "string" ? code : reasonFor(err.status), err.status);
      }
      console.warn("[clawdle] generate failed:", err instanceof Error ? err.message : err);
      return refuse("The picture could not be generated.", "upstream", 502);
    }

    const { asset } = await saveAsset(id, bytes);
    const rect = asked !== undefined
      ? (asked as Rect)
      : defaultRect((await readCanvas(id))?.doc ?? view.doc, (await imageSize(bytes)) ?? { width: 1024, height: 1024 });
    const { rev, applied } = await applyCanvasOps(
      id,
      [{ op: "add", object: { type: "image", asset, rect } }],
      actorOf(request),
      clientId,
    );
    const added = applied[0];
    return NextResponse.json({ asset, object: added.op === "add" ? added.object : null, rev }, { headers: NO_STORE });
  } catch (err) {
    return failure(err, "generate");
  }
}
