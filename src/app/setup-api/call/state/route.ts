import { NextResponse } from "next/server";
import { callState } from "@/lib/call/ring";
import { verifyAssistantMcpBearer } from "@/lib/mcp-token";

export const dynamic = "force-dynamic";

const NO_STORE = { "Cache-Control": "no-store" };

/** GET /setup-api/call/state → the assistant's `call_state` tool: a call is running, ringing, missed, or there is none. */
export async function GET(request: Request) {
  if (!verifyAssistantMcpBearer(request.headers.get("authorization"))) {
    return NextResponse.json({ error: "Only this ClawBox's assistant can ask from here.", code: "assistant_only" }, { status: 403, headers: NO_STORE });
  }
  return NextResponse.json(await callState(), { headers: NO_STORE });
}
