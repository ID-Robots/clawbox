import { NextResponse } from "next/server";
import { endCall, type EndCallAnswer } from "@/lib/call/open-calls";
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
 * Whose assistant asks: a ClawBox user's name, null for the owner, undefined
 * when that is not certain. On OpenClaw the box's plugin names the conversation
 * the tool was called in, over anything the model wrote there. Hermes calls
 * tools without a session, so there, and where the plugin did not run, it is
 * whoever has a turn running: the asking one always is. The owner's channels
 * have none that Hermes' live turns show.
 */
async function askerOf(conversation: unknown): Promise<string | null | undefined> {
  if (typeof conversation === "string" && conversation) return chatKeyUser(conversation);
  try {
    const keys = (await getActiveHarness()) === "hermes"
      ? liveTurnKeys().map((turn) => turn.sessionKey)
      : (await gatewayWsActiveSessions({ timeoutMs: ACTIVE_SESSIONS_MS })).sessionKeys;
    const people = [...new Set(keys.map(chatKeyUser))];
    return people.length > 1 ? undefined : people[0] ?? null;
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
  if (!verifyAssistantMcpBearer(request.headers.get("authorization"))) {
    return NextResponse.json({ error: "Only this ClawBox's assistant can end a call from here.", code: "assistant_only" }, { status: 403, headers: NO_STORE });
  }
  const body = (await request.json().catch(() => null)) as { conversation?: unknown } | null;
  const user = await askerOf(body?.conversation);
  const answer: EndCallAnswer = user === undefined ? { ended: false, reason: "asker_unknown" } : await endCall(user);
  return NextResponse.json(answer, { headers: NO_STORE });
}
