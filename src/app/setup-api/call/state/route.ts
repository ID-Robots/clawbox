import { NextResponse } from "next/server";
import { askerOf, CALL_STATE_TOOL } from "@/lib/call/asker";
import { callState } from "@/lib/call/ring";
import type { CallState } from "@/lib/call/ring-rules";
import { verifyAssistantMcpBearer } from "@/lib/mcp-token";

export const dynamic = "force-dynamic";

const NO_STORE = { "Cache-Control": "no-store" };

/** GET /setup-api/call/state?conversation= → the assistant's `call_state` tool: a call of the person it talks to is running, ringing, missed, or there is none. */
export async function GET(request: Request) {
  const authorization = request.headers.get("authorization") ?? "";
  if (!verifyAssistantMcpBearer(authorization)) {
    return NextResponse.json({ error: "Only this ClawBox's assistant can ask from here.", code: "assistant_only" }, { status: 403, headers: NO_STORE });
  }
  const user = await askerOf(new URL(request.url).searchParams.get("conversation"), authorization, CALL_STATE_TOOL);
  const answer: CallState = user === undefined ? { state: "asker_unknown" } : await callState(user);
  return NextResponse.json(answer, { headers: NO_STORE });
}
