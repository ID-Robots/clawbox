import { NextResponse } from "next/server";
import { readJsonObject } from "@/lib/bounded-json";
import { pushPendingAction } from "@/lib/pending-actions";
import { requireSession } from "@/lib/route-auth";
import { isSameOriginRequest } from "@/lib/same-origin";
import { CLAWDLE_APP_ID } from "@/lib/clawdle/model";
import { NO_STORE, canvasIdOf, crossOrigin, failure, noSuchCanvas, refuse } from "@/lib/clawdle/route-helpers";
import { PRESENT_ASKS, presentCanvas } from "@/lib/clawdle/store";

export const dynamic = "force-dynamic";

// POST /setup-api/clawdle/<id>/present {surface: "window" | "mini" | "chat" | "present", ask?: false}
// — show this canvas somewhere. It is recorded on the canvas (`presented`)
// and becomes current; for a window or the mini mode ONE owner-notice ring
// entry tells every open desktop to open the app on it:
//
//   {type: "open_app", appId: "clawdle", target: {canvasId, mode}}
//
// The ring only OPENS the app; what is drawn travels on the canvas's stream.
// `ask: false` leaves the ring alone: the assistant's tool opens the window
// itself, on the desktop of the person who asked (/setup-api/desktop/act).
// "chat" pushes nothing: the chat draws its card from the recorded surface.
// "present" (present mode) is a view: it and the "window" that ends it only make
// the canvas current, and `presented` stays what it was.
//
//   200 {ok, id, presented: {surface, ts} | null}

const MAX_BODY_BYTES = 1024;

export async function POST(request: Request, ctx: { params: Promise<{ id: string }> }) {
  const denied = await requireSession(request);
  if (denied) return denied;
  if (!isSameOriginRequest(request)) return crossOrigin();

  const read = await readJsonObject(request, MAX_BODY_BYTES);
  if (!read.ok) {
    return read.reason === "too_long"
      ? refuse("That request body is too large.", "too_large", 413)
      : refuse("The body must be a JSON object {surface}.", "invalid_body", 400);
  }
  const surface = PRESENT_ASKS.find((s) => s === read.body.surface);
  if (!surface) return refuse(`surface must be one of ${PRESENT_ASKS.join(", ")}.`, "bad_surface", 400);
  try {
    const id = await canvasIdOf(ctx);
    if (!id) return noSuchCanvas();
    const presented = await presentCanvas(id, surface);
    if (surface !== "chat" && read.body.ask !== false) {
      await pushPendingAction({ type: "open_app", appId: CLAWDLE_APP_ID, target: { canvasId: id, mode: surface } });
    }
    return NextResponse.json({ ok: true, id, presented }, { headers: NO_STORE });
  } catch (err) {
    return failure(err, "present");
  }
}
