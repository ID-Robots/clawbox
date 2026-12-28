import { NextResponse } from "next/server";
import { readJsonObject } from "@/lib/bounded-json";
import { endClawboxAiCall, isClawboxAiCallId } from "@/lib/call/clawbox-ai-live";
import { hasOwnerSession } from "@/lib/owner-session";
import { isSameOriginRequest } from "@/lib/same-origin";

export const dynamic = "force-dynamic";

function answer(body: object, status: number) {
  return NextResponse.json(body, { status, headers: { "Cache-Control": "no-store" } });
}

/**
 * POST /setup-api/call/clawbox-ai/end `{ id }` → 200 `ended`, or 202 `ending`:
 * from then on the box asks the service by itself until the call is over, page
 * or no page. Not refused under the local-only lock: ending sends nothing of
 * the owner's, and a call left open goes on costing minutes.
 */
export async function POST(request: Request) {
  if (!(await hasOwnerSession(request))) return answer({ error: "Only the owner can end the call.", code: "owner_only" }, 403);
  if (!isSameOriginRequest(request)) return answer({ error: "Calls only work from this ClawBox's own pages.", code: "cross_origin" }, 403);
  const read = await readJsonObject(request, 1024);
  if (!read.ok && read.reason === "too_long") return answer({ error: "The request is too large.", code: "too_large" }, 413);
  const id = read.ok ? read.body.id : null;
  if (!isClawboxAiCallId(id)) return answer({ error: "Invalid call.", code: "bad_request" }, 400);
  const status = await endClawboxAiCall(id);
  return answer({ status }, status === "ended" ? 200 : 202);
}
