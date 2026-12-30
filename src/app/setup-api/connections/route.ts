import { NextResponse } from "next/server";

import { microsoftStatus } from "@/lib/connections/microsoft";
import { slackStatus } from "@/lib/connections/slack";
import { verifyAssistantMcpBearer } from "@/lib/mcp-token";
import { microsoftConnectOAuth, slackConnectOAuth } from "@/lib/oauth-config";
import { requireSession } from "@/lib/route-auth";

export const dynamic = "force-dynamic";

/** Which services are connected now, yes or no and nothing more: what decides which tools the assistant has. */
export async function GET(req: Request) {
  if (!verifyAssistantMcpBearer(req.headers.get("authorization"))) {
    const denied = await requireSession(req, { ownerOnly: true });
    if (denied) return denied;
  }
  const [microsoft, slack] = (await Promise.all([microsoftStatus(microsoftConnectOAuth()), slackStatus(slackConnectOAuth())]))
    .map(({ configured, state }) => configured && state === "connected");
  return NextResponse.json({ microsoft, slack }, { headers: { "Cache-Control": "no-store" } });
}
