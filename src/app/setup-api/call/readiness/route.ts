import { NextResponse } from "next/server";
import { mayUseChatKey } from "@/lib/chat-scope";
import { callPrincipalOf } from "@/lib/chat-scope-server";
import { get as getConfig } from "@/lib/config-store";
import { personaOwnerName } from "@/lib/language-persona";
import { PREFERENCE_KEY_PREFIX } from "@/lib/preference-schema";
import { isSameOriginRequest } from "@/lib/same-origin";
import { withoutOthersCall } from "@/lib/call/clawbox-ai-live";
import { CALL_LIVE_MISSING } from "@/lib/call/pick";
import { readCallReadiness } from "@/lib/call/readiness";
import { admitChatRequest, chatLimitSentence } from "@/lib/user-limits";
import { readUserLimits } from "@/lib/user-limits-server";

export const dynamic = "force-dynamic";

const NO_STORE = { "Cache-Control": "no-store" };
/** The gateway's own bound on a session key is 512; a longer one names nothing. */
const SESSION_KEY_MAX = 512;

/**
 * GET /setup-api/call/readiness?sessionKey=&fresh= → which engine a voice call
 * would use on this box, or why there is none. `fresh=1` after a sign-in or a
 * sign-out, which makes the kept answer wrong at once. For a signed-in person
 * and a conversation of their own (`callPrincipalOf`); only the owner may name
 * none, as Settings → Voice does. A user at the owner's chat limit is told so
 * (`limit`), and the page places no call: the same count refuses their turns.
 */
export async function GET(request: Request) {
  const principal = await callPrincipalOf(request);
  if (!principal) {
    return NextResponse.json({ error: "Calls are not available to you on this ClawBox.", code: "not_allowed" }, { status: 403, headers: NO_STORE });
  }
  if (!isSameOriginRequest(request)) {
    return NextResponse.json({ error: "Calls only work from this ClawBox's own pages.", code: "cross_origin" }, { status: 403, headers: NO_STORE });
  }
  const query = new URL(request.url).searchParams;
  const sessionKey = (query.get("sessionKey") ?? "").trim();
  if (sessionKey.length > SESSION_KEY_MAX) {
    return NextResponse.json({ error: "Invalid conversation.", code: "bad_request" }, { status: 400, headers: NO_STORE });
  }
  if (!mayUseChatKey(principal, sessionKey) && !(principal.isOwner && !sessionKey)) {
    return NextResponse.json({ error: "That conversation belongs to someone else on this ClawBox.", code: "not_your_chat" }, { status: 403, headers: NO_STORE });
  }
  try {
    const asked = await readCallReadiness(sessionKey, { fresh: query.get("fresh") === "1" });
    const readiness = asked.clawboxAi ? { ...asked, clawboxAi: withoutOthersCall(asked.clawboxAi, principal.username) } : asked;
    const callerName = principal.isOwner ? await getConfig(`${PREFERENCE_KEY_PREFIX}ui_user_name`).then(personaOwnerName, () => null) : null;
    const verdict = principal.isOwner ? null : admitChatRequest(principal.username, await readUserLimits(), Date.now(), true);
    return NextResponse.json({
      ...readiness,
      ...(callerName ? { callerName } : {}),
      ...(verdict && !verdict.ok ? { limit: chatLimitSentence(verdict) } : {}),
    }, { headers: NO_STORE });
  } catch (err) {
    console.warn("[setup-api/call] could not read the call readiness:", err instanceof Error ? err.name : "unknown");
    return NextResponse.json({ error: "Could not check whether calls work here.", code: "failed" }, { status: 500, headers: NO_STORE });
  }
}

/** How a live call failed to connect, in words of our own making and never the provider's or the gateway's. */
const CONNECTION_DETAIL = /^(?:timeout|peer|(?:no )?gateway|session\.closed|offer \d{3})$/;

/**
 * POST /setup-api/call/readiness {why, detail?} → one line in the log: Automatic
 * placed a simple call on a box that supports live ones. Only the page knows
 * which engine a call went out on in the end. Known words only: nothing else
 * of the request is written down.
 */
export async function POST(request: Request) {
  if (!(await callPrincipalOf(request)) || !isSameOriginRequest(request)) {
    return NextResponse.json({ error: "Calls are not available to you on this ClawBox.", code: "not_allowed" }, { status: 403, headers: NO_STORE });
  }
  const body = (await request.json().catch(() => null)) as { why?: unknown; detail?: unknown } | null;
  const why = CALL_LIVE_MISSING.find((one) => one === body?.why);
  if (!why) return NextResponse.json({ error: "Invalid request body", code: "bad_request" }, { status: 400, headers: NO_STORE });
  const detail = typeof body?.detail === "string" && CONNECTION_DETAIL.test(body.detail) ? ` (${body.detail})` : "";
  console.warn(`[setup-api/call] Automatic placed a simple call, live is supported here: ${why}${detail}`);
  return NextResponse.json({ ok: true }, { headers: NO_STORE });
}
