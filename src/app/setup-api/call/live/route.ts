import { NextResponse } from "next/server";
import { mayUseChatKey, type ChatPrincipal } from "@/lib/chat-scope";
import { callPrincipalOf } from "@/lib/chat-scope-server";
import { DESK_ID_RE } from "@/lib/desktop-command";
import { spokenOn } from "@/lib/desktop-line";
import { isSameOriginRequest } from "@/lib/same-origin";
import { callOver, callStays, holdCall } from "@/lib/call/open-calls";

export const dynamic = "force-dynamic";

const NO_STORE = { "Cache-Control": "no-store" };
/** The page's own id for its call. */
const CALL_ID_RE = /^[\w-]{8,64}$/;
/** As in the readiness route: the gateway's own bound. */
const SESSION_KEY_MAX = 512;

/** Whoever may call; as in the readiness route. */
async function caller(request: Request): Promise<ChatPrincipal | NextResponse> {
  const principal = await callPrincipalOf(request);
  if (!principal) {
    return NextResponse.json({ error: "Calls are not available to you on this ClawBox.", code: "not_allowed" }, { status: 403, headers: NO_STORE });
  }
  if (!isSameOriginRequest(request)) {
    return NextResponse.json({ error: "Calls only work from this ClawBox's own pages.", code: "cross_origin" }, { status: 403, headers: NO_STORE });
  }
  return principal;
}

/** Whose call it is in the book of open calls. */
const userOf = (principal: ChatPrincipal) => (principal.isOwner ? null : principal.username);

const badRequest = () => NextResponse.json({ error: "Invalid call.", code: "bad_request" }, { status: 400, headers: NO_STORE });

/**
 * GET /setup-api/call/live?callId=&sessionKey=&desk= → the page's word that its call
 * is up, kept open until the call should end (`{end:true}`) or for 20 seconds
 * (`{end:false}`: ask again). See src/lib/call/open-calls.ts. `desk`: the
 * desktop the call is on, left out by a page that is none.
 */
export async function GET(request: Request) {
  const principal = await caller(request);
  if (principal instanceof NextResponse) return principal;
  const query = new URL(request.url).searchParams;
  const callId = query.get("callId") ?? "";
  const sessionKey = query.get("sessionKey") ?? "";
  if (!CALL_ID_RE.test(callId) || sessionKey.length > SESSION_KEY_MAX) return badRequest();
  if (!mayUseChatKey(principal, sessionKey) && !(principal.isOwner && !sessionKey)) {
    return NextResponse.json({ error: "That conversation belongs to someone else on this ClawBox.", code: "not_your_chat" }, { status: 403, headers: NO_STORE });
  }
  const desk = query.get("desk") ?? "";
  if (sessionKey) spokenOn(userOf(principal), sessionKey, DESK_ID_RE.test(desk) ? desk : null);
  return NextResponse.json(await holdCall(callId, sessionKey, userOf(principal), request.signal), { headers: NO_STORE });
}

/** POST /setup-api/call/live {callId} → the page's word that its call is over and its microphone off; with `stays`, that it does not end it as asked. */
export async function POST(request: Request) {
  const principal = await caller(request);
  if (principal instanceof NextResponse) return principal;
  const body = (await request.json().catch(() => null)) as { callId?: unknown; stays?: unknown } | null;
  if (typeof body?.callId !== "string" || !CALL_ID_RE.test(body.callId)) return badRequest();
  // Anything but a plain yes must not pass for "it is over, the microphone is off".
  if (body.stays !== undefined && body.stays !== true) return badRequest();
  if (body.stays === true) callStays(body.callId, userOf(principal));
  else callOver(body.callId, userOf(principal));
  return NextResponse.json({ ok: true }, { headers: NO_STORE });
}
