import { NextResponse } from "next/server";
import { settleRing } from "@/lib/call/ring";
import { RING_REPLIES, type RingReply } from "@/lib/call/ring-rules";
import { hasOwnerSession } from "@/lib/owner-session";
import { isSameOriginRequest } from "@/lib/same-origin";

export const dynamic = "force-dynamic";

const NO_STORE = { "Cache-Control": "no-store" };
const refuse = (error: string, code: string, status: number) => NextResponse.json({ error, code }, { status, headers: NO_STORE });

/**
 * POST /setup-api/call/ring/reply {id, reply} → what the owner pressed on an
 * incoming call. 409 when it had stopped ringing, or another screen was first:
 * then there is no call to open. The page opens one only after a 200, and says
 * `failed` when it could not after all.
 */
export async function POST(request: Request) {
  if (!(await hasOwnerSession(request))) return refuse("Only the owner can answer the assistant's call.", "owner_only", 403);
  if (!isSameOriginRequest(request)) return refuse("Calls only work from this ClawBox's own pages.", "cross_origin", 403);
  const body = (await request.json().catch(() => null)) as { id?: unknown; reply?: unknown } | null;
  if (typeof body?.id !== "string" || !(RING_REPLIES as readonly unknown[]).includes(body.reply)) return refuse("Invalid answer.", "bad_request", 400);
  const settled = await settleRing(body.id, body.reply as RingReply);
  return settled ? NextResponse.json(settled, { headers: NO_STORE }) : refuse("It is not ringing any more.", "ring_over", 409);
}
