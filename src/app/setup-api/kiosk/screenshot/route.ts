export const dynamic = "force-dynamic";

import { NextResponse } from "next/server";
import { captureKioskDesktop, kioskConfigured } from "@/lib/kiosk-tabs";
import { hasOwnerSession } from "@/lib/owner-session";
import { isSameOriginRequest } from "@/lib/same-origin";

/**
 * POST /setup-api/kiosk/screenshot → image/png
 *
 * The Screenshot app's real-pixel picture of the kiosk desktop (TASK-2960):
 * the page's own renderer (src/components/screenshot/dom-capture.ts) cannot
 * read a sandboxed or opaque-origin frame — every web app and every proxied
 * /apps/<id>/ server app — so in the kiosk the desktop asks Chrome itself
 * (src/lib/kiosk-tabs.ts, `captureKioskDesktop`).
 *
 * No kiosk (every Jetson) is a 404 and a kiosk that does not answer in time a
 * 503, both `{ available: false }` — the desktop then draws the picture the
 * old way. Never a 500 for either.
 *
 * The OWNER's alone (the owner's cookie — not another signed-in ClawBox user,
 * never the MCP bearer) and OUR PAGE's (same origin): the picture is of the
 * owner's screen, whatever it shows.
 */

const NO_STORE = { "Cache-Control": "no-store" };

function refuse(error: string, code: string, status: number) {
  return NextResponse.json({ error, code }, { status, headers: NO_STORE });
}

export async function POST(req: Request) {
  if (!(await hasOwnerSession(req))) {
    return refuse("Only the owner's own session may capture the kiosk screen", "owner_only", 403);
  }
  if (!isSameOriginRequest(req)) {
    return refuse("This request did not come from the ClawBox page", "cross_origin", 403);
  }
  if (!kioskConfigured()) {
    return NextResponse.json({ available: false }, { status: 404, headers: NO_STORE });
  }
  const png = await captureKioskDesktop();
  if (!png) return NextResponse.json({ available: false }, { status: 503, headers: NO_STORE });
  return new Response(new Uint8Array(png), { headers: { ...NO_STORE, "Content-Type": "image/png" } });
}
