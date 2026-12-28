import { NextRequest, NextResponse } from "next/server";
import { CLOUD_AI_LOCKED_CODE, CLOUD_AI_LOCKED_MESSAGE, isCloudAiLocked } from "@/lib/ai-cloud-lock";
import { boundedBody } from "@/lib/bounded-body";
import { startClawboxAiCall } from "@/lib/call/clawbox-ai-live";
import type { CallErrorCode } from "@/lib/call/engine";
import { readCallSettings } from "@/lib/call/settings";
import { callPrincipalOf } from "@/lib/chat-scope-server";
import { isSameOriginRequest } from "@/lib/same-origin";
import { admitChatRequest, chatLimitSentence } from "@/lib/user-limits";
import { readUserLimits } from "@/lib/user-limits-server";

export const dynamic = "force-dynamic";

/** The service's own limit. */
const MAX_OFFER_BYTES = 64 * 1024;

const STATUS: Partial<Record<CallErrorCode, number>> = {
  limit: 429,
  limit_reached: 429,
  call_active: 409,
  no_engine: 409,
  clawai_sign_in: 403,
  email_unconfirmed: 403,
};

/** A code and nothing of the request: the offer holds the page's network addresses. */
function refuse(error: string, code: string, status: number, detail?: string) {
  return NextResponse.json({ error, code, ...(detail ? { detail } : {}) }, { status, headers: { "Cache-Control": "no-store" } });
}

/**
 * POST /setup-api/call/clawbox-ai/start, `application/sdp` → 201 `{ id, sdp }`:
 * the page's offer for a live call on the box's ClawBox AI plan. The box sends
 * it on with its own token, once (`clawbox-ai-live.ts`). Whoever may call may
 * use the plan's minutes, as typed messages use the plan (TASK-4077).
 */
export async function POST(request: NextRequest) {
  if (!(await callPrincipalOf(request))) return refuse("Calls are not available to you on this ClawBox.", "not_allowed", 403);
  if (!isSameOriginRequest(request)) return refuse("Calls only work from this ClawBox's own pages.", "cross_origin", 403);
  // The last door before a microphone reaches the provider, as on the way through ChatGPT.
  const { preference } = await readCallSettings();
  if (preference !== "auto" && preference !== "clawbox-ai-live") return refuse("Another call engine is chosen in Settings → Voice.", "engine_off", 409);

  const type = (request.headers.get("content-type") ?? "").split(";")[0].trim().toLowerCase();
  if (type !== "application/sdp") return refuse("A call offer has to be SDP.", "bad_type", 415);
  if (Number(request.headers.get("content-length") ?? 0) > MAX_OFFER_BYTES) return refuse("The call offer is too large.", "too_large", 413);
  if (!request.body) return refuse("The call offer is empty.", "bad_offer", 400);
  // Metered as it arrives: a chunked body states no length.
  const metered = boundedBody(request.body, { limit: MAX_OFFER_BYTES });
  let offer: string;
  try {
    offer = await new Response(metered.stream).text();
  } catch {
    return metered.overflowed()
      ? refuse("The call offer is too large.", "too_large", 413)
      : refuse("The call offer did not arrive.", "bad_offer", 400);
  }
  if (!offer.startsWith("v=0")) return refuse("A call offer has to be SDP.", "bad_offer", 400);
  // Asked last: the mode can have gone on, or the caller's right to call gone, while the offer was arriving.
  if (await isCloudAiLocked()) return refuse(CLOUD_AI_LOCKED_MESSAGE, CLOUD_AI_LOCKED_CODE, 409);

  const principal = await callPrincipalOf(request);
  if (!principal) return refuse("Calls are not available to you on this ClawBox.", "not_allowed", 403);

  // The page asked for this at the press, but may have had no answer. Asked here without counting, as there.
  const verdict = principal.isOwner ? null : admitChatRequest(principal.username, await readUserLimits(), Date.now(), true);
  if (verdict && !verdict.ok) return refuse("The chat limit is reached.", "chat_limit", 429, chatLimitSentence(verdict));

  const started = await startClawboxAiCall(offer, request.signal, principal.username);
  if (!started.ok) return refuse("ClawBox AI did not start the call.", started.code, STATUS[started.code] ?? 503, started.detail);
  return NextResponse.json({ id: started.id, sdp: started.sdp }, { status: 201, headers: { "Cache-Control": "no-store" } });
}
