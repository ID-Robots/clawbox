import { NextResponse } from "next/server";
import { endCall } from "@/lib/call/open-calls";
import { verifyAssistantMcpBearer } from "@/lib/mcp-token";

export const dynamic = "force-dynamic";

const NO_STORE = { "Cache-Control": "no-store" };

/**
 * POST /setup-api/call/end → the assistant's `call_end` tool: ends the owner's
 * call and answers once the page that held it has said so, or that it has not.
 * The assistant's own bearer only, never a coding run's; the owner has the End
 * button. Which calls there are comes from the owner's signed-in pages alone
 * (`call/live`), so it can only ever be the owner's own call.
 */
export async function POST(request: Request) {
  if (!verifyAssistantMcpBearer(request.headers.get("authorization"))) {
    return NextResponse.json({ error: "Only this ClawBox's assistant can end a call from here.", code: "assistant_only" }, { status: 403, headers: NO_STORE });
  }
  return NextResponse.json(await endCall(), { headers: NO_STORE });
}
