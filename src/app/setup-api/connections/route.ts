import { NextResponse } from "next/server";

import { microsoftStatus } from "@/lib/connections/microsoft";
import { verifyAssistantMcpBearer } from "@/lib/mcp-token";
import { microsoftConnectOAuth } from "@/lib/oauth-config";
import { requireSession } from "@/lib/route-auth";

export const dynamic = "force-dynamic";

/** Which services are connected now, yes or no and nothing more: what decides which tools the assistant has. */
export async function GET(req: Request) {
  if (!verifyAssistantMcpBearer(req.headers.get("authorization"))) {
    const denied = await requireSession(req, { ownerOnly: true });
    if (denied) return denied;
  }
  const microsoft = await microsoftStatus(microsoftConnectOAuth());
  return NextResponse.json({ microsoft: microsoft.configured && microsoft.state === "connected" }, { headers: { "Cache-Control": "no-store" } });
}
