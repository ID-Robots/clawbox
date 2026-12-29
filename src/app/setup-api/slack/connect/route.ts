import { NextResponse } from "next/server";

import { slackStatus } from "@/lib/connections/slack";
import { slackConnectOAuth } from "@/lib/oauth-config";
import { requireSession } from "@/lib/route-auth";

export const dynamic = "force-dynamic";

/** How the Slack connection is, for Settings → Connections: the owner's alone. Reads this box, asks Slack nothing. */
export async function GET(req: Request) {
  const denied = await requireSession(req, { ownerOnly: true });
  if (denied) return denied;
  return NextResponse.json(await slackStatus(slackConnectOAuth()), { headers: { "Cache-Control": "no-store" } });
}
