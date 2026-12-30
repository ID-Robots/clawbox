import { NextResponse } from "next/server";

import { microsoftStatus } from "@/lib/connections/microsoft";
import { microsoftConnectOAuth } from "@/lib/oauth-config";
import { requireSession } from "@/lib/route-auth";

export const dynamic = "force-dynamic";

/** How the Microsoft connection is, for Settings → Connections: the owner's alone. Reads this box, asks Microsoft nothing. */
export async function GET(req: Request) {
  const denied = await requireSession(req, { ownerOnly: true });
  if (denied) return denied;
  return NextResponse.json(await microsoftStatus(microsoftConnectOAuth()), { headers: { "Cache-Control": "no-store" } });
}
