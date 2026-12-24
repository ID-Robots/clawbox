export const dynamic = "force-dynamic";

import { NextResponse } from "next/server";
import { activateTab, refuseUnlessMayWatch } from "@/lib/vnc-screens";
import { isSameOriginRequest } from "@/lib/same-origin";

/** Bring one tab of a screen's browser to the front: `{ screen, tab }`, both ids from the lists. */
export async function POST(request: Request) {
  if (!isSameOriginRequest(request)) {
    return NextResponse.json({ error: "This can only be done from this ClawBox's own pages.", code: "cross_origin" }, { status: 403 });
  }
  const refused = await refuseUnlessMayWatch(request);
  if (refused) return refused;
  const body = (await request.json().catch(() => null)) as { screen?: unknown; tab?: unknown } | null;
  const outcome = await activateTab(typeof body?.screen === "string" ? body.screen : "", typeof body?.tab === "string" ? body.tab : "");
  if (outcome === "ok") return NextResponse.json({ ok: true }, { headers: { "Cache-Control": "no-store" } });
  if (outcome === "unknown_screen") return NextResponse.json({ error: "That screen is not there any more.", code: "screen_gone" }, { status: 404 });
  if (outcome === "unknown_tab") return NextResponse.json({ error: "That tab is not open any more.", code: "tab_gone" }, { status: 404 });
  return NextResponse.json({ error: "The browser did not bring that tab forward.", code: "activate_failed" }, { status: 502 });
}
