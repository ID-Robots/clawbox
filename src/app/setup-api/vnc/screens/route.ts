export const dynamic = "force-dynamic";

import { NextResponse } from "next/server";
import { listScreens, refuseUnlessMayWatch } from "@/lib/vnc-screens";

/**
 * The screens the Agent Browser app can watch: the box's own and every extra
 * VNC screen that is up (TASK-3885, docs/agents/browser.md). Ids and labels
 * only — never a port. Asked of the same people as the Remote Desktop.
 */
export async function GET(request: Request) {
  const refused = await refuseUnlessMayWatch(request);
  if (refused) return refused;
  return NextResponse.json({ screens: await listScreens() }, { headers: { "Cache-Control": "no-store" } });
}
