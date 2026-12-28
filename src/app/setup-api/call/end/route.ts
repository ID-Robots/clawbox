import { NextResponse } from "next/server";
import { askerOf } from "@/lib/call/asker";
import { endCall, type EndCallAnswer } from "@/lib/call/open-calls";
import { verifyAssistantMcpBearer } from "@/lib/mcp-token";

export const dynamic = "force-dynamic";

const NO_STORE = { "Cache-Control": "no-store" };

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
  const user = await askerOf(body?.conversation, authorization);
  const answer: EndCallAnswer = user === undefined ? { ended: false, reason: "asker_unknown" } : await endCall(user);
  return NextResponse.json(answer, { headers: NO_STORE });
}
