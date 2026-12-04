import { NextResponse } from "next/server";

import { disconnectGoogle, readGoogleConnectStatus } from "@/lib/google-connect";
import { googleConnectOAuth } from "@/lib/oauth-config";
import { requireSession } from "@/lib/route-auth";
import { isSameOriginRequest } from "@/lib/same-origin";

export const dynamic = "force-dynamic";

/** Disconnect the Google account "Connect Google" connected; answers the new status. */
export async function POST(req: Request) {
  const denied = await requireSession(req, { ownerOnly: true });
  if (denied) return denied;
  if (!isSameOriginRequest(req)) {
    return NextResponse.json(
      { error: "Google can only be disconnected from this ClawBox's own pages.", code: "cross_origin" },
      { status: 403 },
    );
  }
  const config = googleConnectOAuth();
  const result = await disconnectGoogle(config);
  const status = await readGoogleConnectStatus(config);
  if (!result.ok) return NextResponse.json({ ...status, error: result.error, code: result.code }, { status: result.status });
  return NextResponse.json({ ...status, revoked: result.revoked });
}
