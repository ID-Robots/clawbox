import { NextResponse } from "next/server";

import { readJsonObject } from "@/lib/bounded-json";
import { requireSession } from "@/lib/route-auth";
import { isSameOriginRequest } from "@/lib/same-origin";
import type { ConnectionStatus, SignInProblem } from "./status";
import { nonEmpty } from "./store";

/** The answer to a button of Settings → Connections: how it is now, and what went wrong with this press. */
export const pageAnswer = (status: ConnectionStatus, extra: { problem?: SignInProblem; revoked?: boolean; url?: string } = {}, http = 200) =>
  NextResponse.json({ ...status, ...extra }, { status: http, headers: { "Cache-Control": "no-store" } });

export const refusal = (code: string, error: string, status: number) =>
  NextResponse.json({ error, code }, { status, headers: { "Cache-Control": "no-store" } });

/** The account the owner confirmed Disconnect for, as the card showed it; null for Cancel, which ends whatever is there. A request that cannot be read is refused, never taken for a Cancel. */
export async function accountShown(req: Request): Promise<string | null | Response> {
  const read = await readJsonObject(req, 4_096);
  if (!read.ok) return read.reason === "too_long" ? refusal("body_too_large", "That request body is too large.", 413) : refusal("bad_body", "Invalid JSON.", 400);
  const account = read.body.account ?? null;
  return account === null ? null : nonEmpty(account) ?? refusal("bad_body", "That is not an account.", 400);
}

/** Only the owner, never the assistant's bearer, and only from this box's own pages; null when it may go on. */
export async function refuseUnlessOwnerPage(req: Request): Promise<Response | null> {
  const denied = await requireSession(req, { ownerOnly: true });
  if (denied) return denied;
  return isSameOriginRequest(req) ? null : refusal("cross_origin", "Connections can only be changed from this ClawBox's own pages.", 403);
}
