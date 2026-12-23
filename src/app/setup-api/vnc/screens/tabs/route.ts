export const dynamic = "force-dynamic";

import { NextResponse } from "next/server";
import { listTabs, refuseUnlessMayWatch } from "@/lib/vnc-screens";

/**
 * The open tabs of the browser on one screen (`?screen=<id>`), real pages only:
 * title, address, which one is in front, and whether it is a coding run's.
 */
export async function GET(request: Request) {
  const refused = await refuseUnlessMayWatch(request);
  if (refused) return refused;
  const screen = new URL(request.url).searchParams.get("screen") ?? "";
  const tabs = await listTabs(screen);
  if (!tabs) return NextResponse.json({ error: "That screen is not there any more.", code: "screen_gone" }, { status: 404 });
  return NextResponse.json({ tabs }, { headers: { "Cache-Control": "no-store" } });
}
