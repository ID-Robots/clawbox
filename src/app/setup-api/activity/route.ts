import { NextResponse } from "next/server";
import { hasOwnerSession } from "@/lib/owner-session";
import { isSameOriginRequest } from "@/lib/same-origin";
import { mayUseChatKey } from "@/lib/chat-scope";
import { chatPrincipalOf, SESSION_UNKNOWN } from "@/lib/chat-scope-server";
import { isSentinelSessionKey, sessionKeyKind } from "@/lib/live-activity";
import { readLiveActivity } from "@/lib/live-activity-server";
import { GatewayRpcError, GatewayWsUnavailableError, gatewayWsCall } from "@/lib/openclaw-gateway-ws";

export const dynamic = "force-dynamic";

const NO_STORE = { "Cache-Control": "no-store" };
const OWNER_ONLY = { error: "Only the owner can see and stop what is running on this ClawBox.", code: "owner_only" };
/** Longer than any key the gateway or the chat routes mint; a bound, not a format. */
const MAX_SESSION_KEY_CHARS = 512;

/**
 * GET → { runtime, rows, sources } — what is running on the box right now
 * (src/lib/live-activity-server.ts). The owner's alone: the list names every
 * conversation with a turn in flight. Never a 500: a source that fails is
 * reported unavailable beside the rows the others gave.
 */
export async function GET(request: Request) {
  if (!(await hasOwnerSession(request))) {
    return NextResponse.json(OWNER_ONLY, { status: 403, headers: NO_STORE });
  }
  const who = await chatPrincipalOf(request);
  if (!who) return NextResponse.json(SESSION_UNKNOWN, { status: 503, headers: NO_STORE });
  try {
    return NextResponse.json(await readLiveActivity(who), { headers: NO_STORE });
  } catch (err) {
    console.warn("[live-activity] read failed:", err instanceof Error ? err.message : err);
    return NextResponse.json({ runtime: null, rows: [], sources: {}, error: "read_failed" }, { headers: NO_STORE });
  }
}

/**
 * POST { sessionKey } → { ok } — stop the OpenClaw turn running in that
 * conversation, with the gateway's `chat.abort`: the very RPC the chat's own
 * Stop sends (openclaw-gateway-adapter.ts `abortTurn`). This view's only stop
 * of its own; every other kind is stopped through its own existing route
 * (live-activity.ts `stopRequestFor`). A scheduled job's run is not stopped
 * here, and nor is another person's conversation.
 */
export async function POST(request: Request) {
  if (!(await hasOwnerSession(request))) {
    return NextResponse.json(OWNER_ONLY, { status: 403 });
  }
  if (!isSameOriginRequest(request)) {
    return NextResponse.json({ error: "This can only be done from this ClawBox's own pages.", code: "cross_origin" }, { status: 403 });
  }
  let body: unknown;
  try {
    body = await request.json();
  } catch {
    return NextResponse.json({ error: "Invalid request body", code: "invalid_body" }, { status: 400 });
  }
  const raw = (body as { sessionKey?: unknown } | null)?.sessionKey;
  const sessionKey = typeof raw === "string" ? raw.trim() : "";
  if (!sessionKey || sessionKey.length > MAX_SESSION_KEY_CHARS) {
    return NextResponse.json({ error: "Name the conversation: sessionKey", code: "invalid_session_key" }, { status: 400 });
  }
  if (sessionKeyKind(sessionKey) === "automation" || isSentinelSessionKey(sessionKey)) {
    return NextResponse.json({ error: "That run cannot be stopped here.", code: "not_stoppable" }, { status: 409 });
  }
  const who = await chatPrincipalOf(request);
  if (!who) return NextResponse.json(SESSION_UNKNOWN, { status: 503 });
  if (!mayUseChatKey(who, sessionKey)) {
    return NextResponse.json({ error: "That conversation belongs to someone else on this ClawBox.", code: "not_your_chat" }, { status: 403 });
  }
  try {
    await gatewayWsCall("chat.abort", { sessionKey });
    return NextResponse.json({ ok: true });
  } catch (err) {
    if (err instanceof GatewayWsUnavailableError) {
      return NextResponse.json({ error: "The gateway is not answering.", code: "gateway_unavailable" }, { status: 503 });
    }
    const code = err instanceof GatewayRpcError ? err.code : "abort_failed";
    console.warn("[live-activity] chat.abort failed:", err instanceof Error ? err.message : err);
    return NextResponse.json({ error: "Could not stop that run.", code }, { status: 502 });
  }
}
