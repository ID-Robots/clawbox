import { NextRequest, NextResponse } from "next/server";
import { boundedBody } from "@/lib/bounded-body";
import { CALL_OFFER_PATH } from "@/lib/call/engine";
import { readCallSettings } from "@/lib/call/settings";
import { mayUseChatKey } from "@/lib/chat-scope";
import { callPrincipalOf } from "@/lib/chat-scope-server";
import { proxyGatewayRequest } from "@/lib/gateway-proxy";
import { getActiveHarness } from "@/lib/harness";
import { CLOUD_AI_LOCKED_CODE, CLOUD_AI_LOCKED_MESSAGE, isCloudAiLocked } from "@/lib/ai-cloud-lock";
import { openclawIsAbsent } from "@/lib/openclaw-config";
import { isSameOriginRequest } from "@/lib/same-origin";
import { callSecretKey } from "../../../../../../scripts/chat-scope.js";

export const dynamic = "force-dynamic";

/** An SDP offer with one audio track is a few KB; the gateway itself would take four times this. */
const MAX_OFFER_BYTES = 64 * 1024;

/**
 * Refusals carry a code and nothing of the request: the offer holds the page's
 * network addresses and the header a one-use secret. Neither is ever logged.
 */
function refuse(error: string, code: string, status: number, headers: Record<string, string> = {}) {
  return NextResponse.json({ error, code }, { status, headers: { "Cache-Control": "no-store", ...headers } });
}

/**
 * POST /plugins/openai/realtime/calls — the page's SDP offer for a live call,
 * on its way to the gateway's own route of that name.
 *
 * It cannot go through the `fallback` rewrite: Next stamps `x-forwarded-*` on
 * those, and the gateway answers a request with client attribution 403. And it
 * is not handed over as it came: the gateway gets a fresh request holding the
 * offer, its content type and the one-use secret `talk.client.create` gave the
 * page — never the caller's ClawBox cookie.
 *
 * The secret is what names the conversation: a user's was made over their own
 * relayed socket, which noted whose it is (scripts/chat-scope.js), and one
 * made for anybody else's is refused. The owner's are not relayed, so one the
 * box knows nothing of is theirs alone.
 */
export async function POST(request: NextRequest) {
  if (openclawIsAbsent() || (await getActiveHarness()) !== "openclaw") return refuse("Not found", "not_found", 404);
  const principal = await callPrincipalOf(request);
  if (!principal) return refuse("Calls are not available to you on this ClawBox.", "not_allowed", 403);
  if (!isSameOriginRequest(request)) return refuse("Calls only work from this ClawBox's own pages.", "cross_origin", 403);
  // The last door before a microphone reaches the provider: a page that has not
  // heard of the owner's choice yet must not take it past that choice.
  const { preference } = await readCallSettings();
  if (preference === "simple" || preference === "clawbox-ai-live") return refuse("Another call engine is chosen in Settings → Voice.", "engine_off", 409);
  if (await isCloudAiLocked()) return refuse(CLOUD_AI_LOCKED_MESSAGE, CLOUD_AI_LOCKED_CODE, 409);

  const type = (request.headers.get("content-type") ?? "").split(";")[0].trim().toLowerCase();
  if (type !== "application/sdp") return refuse("A call offer has to be SDP.", "bad_type", 415);
  const authorization = request.headers.get("authorization") ?? "";
  if (!/^Bearer \S+$/i.test(authorization)) return refuse("The call was not set up.", "no_secret", 401);
  const sessionKey = callSecretKey(authorization.slice("Bearer ".length));
  if (sessionKey === null ? !principal.isOwner : !mayUseChatKey(principal, sessionKey)) {
    return refuse("That call belongs to someone else on this ClawBox.", "not_your_chat", 403);
  }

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
  if (!offer.trim()) return refuse("The call offer is empty.", "bad_offer", 400);
  // Asked again: the mode can have gone on, or the caller's right to call gone, while the offer was arriving.
  if (await isCloudAiLocked()) return refuse(CLOUD_AI_LOCKED_MESSAGE, CLOUD_AI_LOCKED_CODE, 409);
  if (!(await callPrincipalOf(request))) return refuse("Calls are not available to you on this ClawBox.", "not_allowed", 403);

  const answer = await proxyGatewayRequest(
    new NextRequest(new URL(CALL_OFFER_PATH, request.url), {
      method: "POST",
      headers: { Authorization: authorization, "Content-Type": "application/sdp" },
      body: offer,
    }),
  );
  answer.headers.set("Cache-Control", "no-store");
  return answer;
}
