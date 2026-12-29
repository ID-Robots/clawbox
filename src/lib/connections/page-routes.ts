import { NextResponse } from "next/server";

import { requireSession } from "@/lib/route-auth";
import { isSameOriginRequest } from "@/lib/same-origin";
import type { ConnectionStatus, SignInProblem } from "./status";

/** The answer to a button of Settings → Connections: how it is now, and what went wrong with this press. */
export const pageAnswer = (status: ConnectionStatus, extra: { problem?: SignInProblem; revoked?: boolean; url?: string } = {}, http = 200) =>
  NextResponse.json({ ...status, ...extra }, { status: http, headers: { "Cache-Control": "no-store" } });

export const refusal = (code: string, error: string, status: number) =>
  NextResponse.json({ error, code }, { status, headers: { "Cache-Control": "no-store" } });

/** Only the owner, never the assistant's bearer, and only from this box's own pages; null when it may go on. */
export async function refuseUnlessOwnerPage(req: Request): Promise<Response | null> {
  const denied = await requireSession(req, { ownerOnly: true });
  if (denied) return denied;
  return isSameOriginRequest(req) ? null : refusal("cross_origin", "Connections can only be changed from this ClawBox's own pages.", 403);
}
