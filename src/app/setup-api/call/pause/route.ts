import { NextResponse } from "next/server";
import { askerOf } from "@/lib/call/asker";
import { pauseCall, type PauseCallAnswer } from "@/lib/call/open-calls";
import { verifyAssistantMcpBearer } from "@/lib/mcp-token";

export const dynamic = "force-dynamic";

const NO_STORE = { "Cache-Control": "no-store" };

/**
 * POST /setup-api/call/pause {conversation?} → the assistant's `call_pause`
 * tool: pauses the call of the person who asked for it, by the rules of
 * `call/end`. To go on is the person's own press: nothing here opens a
 * microphone.
 */
export async function POST(request: Request) {
  const authorization = request.headers.get("authorization") ?? "";
  if (!verifyAssistantMcpBearer(authorization)) {
    return NextResponse.json({ error: "Only this ClawBox's assistant can pause a call from here.", code: "assistant_only" }, { status: 403, headers: NO_STORE });
  }
  const body = (await request.json().catch(() => null)) as { conversation?: unknown } | null;
  const user = await askerOf(body?.conversation, authorization);
  const answer: PauseCallAnswer = user === undefined ? { paused: false, reason: "asker_unknown" } : await pauseCall(user);
  return NextResponse.json(answer, { headers: NO_STORE });
}
