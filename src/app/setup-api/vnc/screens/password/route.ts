export const dynamic = "force-dynamic";

import { NextResponse } from "next/server";
import { refuseUnlessMayWatch, screenCredentials } from "@/lib/vnc-screens";
import { isSameOriginRequest } from "@/lib/same-origin";

/**
 * The VNC password of one screen, for the picture the person is about to watch:
 * POST, same origin, never cached, never in a URL. The person who may watch is
 * the only one who is answered; a screen without a password answers null.
 */
export async function POST(request: Request) {
  if (!isSameOriginRequest(request)) {
    return NextResponse.json({ error: "This can only be done from this ClawBox's own pages.", code: "cross_origin" }, { status: 403 });
  }
  const refused = await refuseUnlessMayWatch(request);
  if (refused) return refused;
  const body = (await request.json().catch(() => null)) as { screen?: unknown } | null;
  const credentials = await screenCredentials(typeof body?.screen === "string" ? body.screen : "");
  if (!credentials) return NextResponse.json({ error: "That screen is not there any more.", code: "screen_gone" }, { status: 404 });
  return NextResponse.json(credentials, { headers: { "Cache-Control": "no-store" } });
}
