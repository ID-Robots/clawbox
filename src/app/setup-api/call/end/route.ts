import crypto from "crypto";
import { NextResponse } from "next/server";
import { endCall, hasOpenCall, type EndCallAnswer } from "@/lib/call/open-calls";
import { chatKeyUser } from "@/lib/chat-scope";
import { getActiveHarness } from "@/lib/harness";
import { liveTurnKeys } from "@/lib/harness/hermes-live-turn";
import { verifyAssistantMcpBearer } from "@/lib/mcp-token";
import { gatewayWsActiveSessions } from "@/lib/openclaw-gateway-ws";

export const dynamic = "force-dynamic";

const NO_STORE = { "Cache-Control": "no-store" };

/** The gateway answers in well under a second; the tool waits for this route. */
const ACTIVE_SESSIONS_MS = 2_500;

/**
 * The conversation OpenClaw's plugin named (`signedConversation` in
 * clawbox-local-lean), proven with the assistant's bearer; null for a name
 * without that proof, which only the model can have written.
 */
function provenConversation(named: unknown, bearer: string): string | null {
  const [, mark, key] = (typeof named === "string" && /^([0-9a-f]{64}) (.+)$/.exec(named)) || [];
  if (!mark) return null;
  const due = crypto.createHmac("sha256", bearer).update(`call_end ${key}`).digest();
  return crypto.timingSafeEqual(Buffer.from(mark, "hex"), due) ? key : null;
}

/** A conversation of the owner's on OpenClaw: the main one, a tab, or a channel's. */
const OWNER_CONVERSATION = /^agent:[^:]+:(?:[^:]+|[^:]+:(?:[^:]+:)?(?:direct|group|channel):.+)(?::thread:.+)?$/i;

/** Whose conversation it is; undefined for a run nobody talks in (a sub-agent, a schedule), whose name does not say who started it. */
function personOf(key: string): string | null | undefined {
  return chatKeyUser(key) ?? (/^agent:/i.test(key) && !OWNER_CONVERSATION.test(key) ? undefined : null);
}

/**
 * Whose assistant asks: a ClawBox user's name, null for the owner, undefined
 * when that is not certain. On OpenClaw the box's plugin names the conversation
 * the tool was called in. Hermes calls tools without a session, so there, and
 * where the plugin did not run, it is whoever has a turn running: the asking
 * one always is. Only the owner's channels on Hermes have none that shows: with
 * a call of the owner's up, a user's turn there may not be the one that asks.
 */
async function askerOf(named: unknown, bearer: string): Promise<string | null | undefined> {
  const conversation = provenConversation(named, bearer);
  if (conversation) return personOf(conversation);
  try {
    const hermes = (await getActiveHarness()) === "hermes";
    const keys = hermes
      ? liveTurnKeys().map((turn) => turn.sessionKey)
      : (await gatewayWsActiveSessions({ timeoutMs: ACTIVE_SESSIONS_MS })).sessionKeys;
    const people = [...new Set(keys.map(personOf))];
    if (people.length === 1) return hermes && people[0] !== null && hasOpenCall(null) ? undefined : people[0];
    return people.length === 0 && hermes ? null : undefined;
  } catch {
    return undefined;
  }
}

/**
 * POST /setup-api/call/end {conversation?} → the assistant's `call_end` tool:
 * ends the call of the person who asked for it and answers once the page that
 * held it has said so, or that it has not. The assistant's own bearer only,
 * never a coding run's; people have the End button. Which calls there are comes
 * from the signed-in pages alone (`call/live`), and only the asker's own is
 * ever ended: with nobody certain to have asked, none is.
 */
export async function POST(request: Request) {
  const authorization = request.headers.get("authorization") ?? "";
  if (!verifyAssistantMcpBearer(authorization)) {
    return NextResponse.json({ error: "Only this ClawBox's assistant can end a call from here.", code: "assistant_only" }, { status: 403, headers: NO_STORE });
  }
  const body = (await request.json().catch(() => null)) as { conversation?: unknown } | null;
  const user = await askerOf(body?.conversation, authorization.replace(/^Bearer\s+/i, "").trim());
  const answer: EndCallAnswer = user === undefined ? { ended: false, reason: "asker_unknown" } : await endCall(user);
  return NextResponse.json(answer, { headers: NO_STORE });
}
