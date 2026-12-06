import { NextResponse } from "next/server";

import { startGoogleConnect } from "@/lib/google-connect";
import { googleConnectOAuth } from "@/lib/oauth-config";
import { requireSession } from "@/lib/route-auth";
import { isSameOriginRequest } from "@/lib/same-origin";

export const dynamic = "force-dynamic";

/**
 * Start "Connect Google": the Google consent address for the browser. The
 * owner only (never the agent's MCP bearer) and only from this box's own
 * pages, whose Origin is where the relay sends the browser back to.
 */
export async function POST(req: Request) {
  const denied = await requireSession(req, { ownerOnly: true });
  if (denied) return denied;
  if (!isSameOriginRequest(req)) {
    return NextResponse.json(
      { error: "Google can only be connected from this ClawBox's own pages.", code: "cross_origin" },
      { status: 403 },
    );
  }
  const config = googleConnectOAuth();
  if (!config) {
    return NextResponse.json(
      { error: "ClawBox's Google sign-in is not set up on this box.", code: "not_configured" },
      { status: 404 },
    );
  }
  const result = await startGoogleConnect(config, req.headers.get("origin")?.trim() ?? "");
  if (!result.ok) return NextResponse.json({ error: result.error, code: result.code }, { status: result.status });
  return NextResponse.json({ url: result.url }, { headers: { "Cache-Control": "no-store" } });
}
