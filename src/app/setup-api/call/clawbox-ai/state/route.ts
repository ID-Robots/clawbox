import { NextResponse } from "next/server";
import { isCloudAiLocked } from "@/lib/ai-cloud-lock";
import { claimClawboxAiCall, isClawboxAiCallId, isSomeoneElsesCall, readClawboxAiLive, withoutOthersCall } from "@/lib/call/clawbox-ai-live";
import { CLAWBOX_AI_CALL_POLL_MS } from "@/lib/call/engine";
import { callPrincipalOf } from "@/lib/chat-scope-server";
import { isSameOriginRequest } from "@/lib/same-origin";

export const dynamic = "force-dynamic";

const NO_STORE = { "Cache-Control": "no-store" };
/** The service is asked at most this long for one answer to the page. */
const WAIT_MS = 5_000;

/**
 * GET /setup-api/call/clawbox-ai/state?callId=<id> → `{ live }`: what is left of
 * the plan's live minutes and of the call that is up, by the service's own
 * count; null while the service does not say, and `locked` under local-only. A page in a call asks every
 * fifteen seconds, and that is also how the box knows the page is still there.
 */
export async function GET(request: Request) {
  const principal = await callPrincipalOf(request);
  if (!principal) {
    return NextResponse.json({ error: "Calls are not available to you on this ClawBox.", code: "not_allowed" }, { status: 403, headers: NO_STORE });
  }
  if (!isSameOriginRequest(request)) {
    return NextResponse.json({ error: "Calls only work from this ClawBox's own pages.", code: "cross_origin" }, { status: 403, headers: NO_STORE });
  }
  const call = new URL(request.url).searchParams.get("callId");
  if (call !== null && !isClawboxAiCallId(call)) {
    return NextResponse.json({ error: "Invalid call.", code: "bad_request" }, { status: 400, headers: NO_STORE });
  }
  if (call !== null && isSomeoneElsesCall(call, principal.username)) {
    return NextResponse.json({ error: "That call belongs to someone else on this ClawBox.", code: "not_your_call" }, { status: 403, headers: NO_STORE });
  }
  if (call !== null) await claimClawboxAiCall(call, principal.username);
  // The page hangs up by itself: the sound does not run through this box.
  if (await isCloudAiLocked()) return NextResponse.json({ live: null, locked: true }, { headers: NO_STORE });
  // A shade under the page's own pace, so that every question gets a new count.
  const live = await readClawboxAiLive({ maxAgeMs: CLAWBOX_AI_CALL_POLL_MS - 5_000, waitMs: WAIT_MS }).catch(() => null);
  return NextResponse.json({ live: live ? withoutOthersCall(live, principal.username) : null }, { headers: NO_STORE });
}
