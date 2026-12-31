import { NextResponse } from "next/server";
import { mayUseChatKey, type ChatPrincipal } from "@/lib/chat-scope";
import { callPrincipalOf } from "@/lib/chat-scope-server";
import { isSameOriginRequest } from "@/lib/same-origin";
import { callOver, callPaused, callScreen, callStays, holdCall, type ScreenWord } from "@/lib/call/open-calls";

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

/** A picture of a screen, as the page makes them: a JPEG, in base64. Far more than one takes. */
const PICTURE_RE = /^\/9j\/[A-Za-z0-9+/]+=*$/;
const PICTURE_MAX = 8 * 1024 * 1024;

function screenWord(said: unknown): ScreenWord | null {
  if (said === "stopped" || said === "not_sharing" || said === "paused" || said === "no_picture") return said;
  const picture = (said as { picture?: unknown } | null)?.picture;
  return typeof picture === "string" && picture.length <= PICTURE_MAX && PICTURE_RE.test(picture) ? { picture } : null;
}

const badRequest = () => NextResponse.json({ error: "Invalid call.", code: "bad_request" }, { status: 400, headers: NO_STORE });

/**
 * GET /setup-api/call/live?callId=&sessionKey= → the page's word that its call
 * is up, kept open until the call should end (`{end:true}`) or be paused
 * (`{pause:true}`), or its shared screen is asked for (`{screen:"look"}`) or should
 * be shared no more (`{screen:"stop"}`), or for 20 seconds (`{end:false}`: ask
 * again). See src/lib/call/open-calls.ts.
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
  return NextResponse.json(await holdCall(callId, sessionKey, userOf(principal), request.signal), { headers: NO_STORE });
}

/** POST /setup-api/call/live {callId} → the page's word that its call is over and its microphone off; with `stays`, that it does not do as asked; with `paused`, that the call is paused as asked; with `screen`, what it says of the screen shared in it. */
export async function POST(request: Request) {
  const principal = await caller(request);
  if (principal instanceof NextResponse) return principal;
  const body = (await request.json().catch(() => null)) as { callId?: unknown; stays?: unknown; paused?: unknown; screen?: unknown } | null;
  if (typeof body?.callId !== "string" || !CALL_ID_RE.test(body.callId)) return badRequest();
  // Anything but a plain yes must not pass for "it is over, the microphone is off".
  if ([body.stays, body.paused].some((word) => word !== undefined && word !== true)) return badRequest();
  const screen = body.screen === undefined ? undefined : screenWord(body.screen);
  if (screen === null) return badRequest();
  if (screen !== undefined) {
    // Given up by its page, which may have been asked for a newer picture since: this one is no answer to that.
    if (!request.signal.aborted) callScreen(body.callId, userOf(principal), screen);
  }
  else if (body.paused === true) callPaused(body.callId, userOf(principal));
  else if (body.stays === true) callStays(body.callId, userOf(principal));
  else callOver(body.callId, userOf(principal));
  return NextResponse.json({ ok: true }, { headers: NO_STORE });
}
