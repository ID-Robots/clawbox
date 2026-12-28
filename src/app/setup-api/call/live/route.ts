import { NextResponse } from "next/server";
import { hasOwnerSession } from "@/lib/owner-session";
import { isSameOriginRequest } from "@/lib/same-origin";
import { callOver, callStays, holdCall } from "@/lib/call/open-calls";

export const dynamic = "force-dynamic";

const NO_STORE = { "Cache-Control": "no-store" };
/** The page's own id for its call. */
const CALL_ID_RE = /^[\w-]{8,64}$/;
/** As in the readiness route: the gateway's own bound. */
const SESSION_KEY_MAX = 512;

async function refusal(request: Request): Promise<NextResponse | null> {
  if (!(await hasOwnerSession(request))) {
    return NextResponse.json({ error: "Only the owner can call the assistant.", code: "owner_only" }, { status: 403, headers: NO_STORE });
  }
  if (!isSameOriginRequest(request)) {
    return NextResponse.json({ error: "Calls only work from this ClawBox's own pages.", code: "cross_origin" }, { status: 403, headers: NO_STORE });
  }
  return null;
}

const badRequest = () => NextResponse.json({ error: "Invalid call.", code: "bad_request" }, { status: 400, headers: NO_STORE });

/**
 * GET /setup-api/call/live?callId=&sessionKey= → the page's word that its call
 * is up, kept open until the call should end (`{end:true}`) or for 20 seconds
 * (`{end:false}`: ask again). See src/lib/call/open-calls.ts.
 */
export async function GET(request: Request) {
  const refused = await refusal(request);
  if (refused) return refused;
  const query = new URL(request.url).searchParams;
  const callId = query.get("callId") ?? "";
  const sessionKey = query.get("sessionKey") ?? "";
  if (!CALL_ID_RE.test(callId) || sessionKey.length > SESSION_KEY_MAX) return badRequest();
  return NextResponse.json(await holdCall(callId, sessionKey, request.signal), { headers: NO_STORE });
}

/** POST /setup-api/call/live {callId} → the page's word that its call is over and its microphone off; with `stays`, that it does not end it as asked. */
export async function POST(request: Request) {
  const refused = await refusal(request);
  if (refused) return refused;
  const body = (await request.json().catch(() => null)) as { callId?: unknown; stays?: unknown } | null;
  if (typeof body?.callId !== "string" || !CALL_ID_RE.test(body.callId)) return badRequest();
  // Anything but a plain yes must not pass for "it is over, the microphone is off".
  if (body.stays !== undefined && body.stays !== true) return badRequest();
  if (body.stays === true) callStays(body.callId);
  else callOver(body.callId);
  return NextResponse.json({ ok: true }, { headers: NO_STORE });
}
