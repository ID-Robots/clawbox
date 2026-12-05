import { NextResponse } from "next/server";

import { readGoogleConnectStatus } from "@/lib/google-connect";
import { googleConnectOAuth } from "@/lib/oauth-config";
import { requireSession } from "@/lib/route-auth";

export const dynamic = "force-dynamic";

/** "Connect Google" status for the Settings card: the owner's alone. */
export async function GET(req: Request) {
  const denied = await requireSession(req, { ownerOnly: true });
  if (denied) return denied;
  return NextResponse.json(await readGoogleConnectStatus(googleConnectOAuth()), {
    headers: { "Cache-Control": "no-store" },
  });
}
