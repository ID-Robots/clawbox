import { NextResponse } from "next/server";
import { isAgentId } from "@/lib/agent-spend-caps";
import { checkSpendGate } from "@/lib/agent-spend-caps-server";
import { verifyMcpBearer } from "@/lib/mcp-token";
import { requireSession } from "@/lib/route-auth";

export const dynamic = "force-dynamic";

const NO_STORE = { "Cache-Control": "no-store" };

/**
 * POST /setup-api/ai-models/spend-caps/gate — may this agent's next model call
 * go? (TASK-3706). Asked by the runtimes' spend-cap plugins
 * (scripts/openclaw-plugins/clawbox-spend-cap, scripts/hermes-plugins/
 * clawbox_spend_cap) with the box's MCP bearer, and only for an agent the caps
 * file names — an agent with no cap never gets here.
 *
 * Body `{ agentId, provider, runtime?, model?, baseUrl? }` →
 * `{ allowed: true }` or `{ allowed: false, reason }`, `reason` being the
 * sentence the agent's chat shows. Also owes the owner the 80% notice.
 * `runtime` is the asking plugin's own ("openclaw" | "hermes"): the decision
 * is that runtime's even while a harness switch is still being written.
 */
export async function POST(request: Request): Promise<NextResponse> {
  if (!verifyMcpBearer(request.headers.get("authorization"))) {
    const denied = await requireSession(request, { ownerOnly: true });
    if (denied) return denied;
  }
  let body: Record<string, unknown>;
  try {
    const parsed: unknown = await request.json();
    body = parsed && typeof parsed === "object" ? (parsed as Record<string, unknown>) : {};
  } catch {
    return NextResponse.json({ error: "The body must be JSON." }, { status: 400 });
  }
  // A string within its length, or absent (model, baseUrl): a malformed field
  // is refused, never read as an unknown provider.
  const str = (v: unknown, max: number) => (typeof v === "string" && v.length <= max ? v.trim() : null);
  const agentId = body.agentId;
  if (!isAgentId(agentId)) return NextResponse.json({ error: "agentId is not an agent id." }, { status: 400 });
  const runtime = body.runtime;
  if (runtime !== undefined && runtime !== "openclaw" && runtime !== "hermes") {
    return NextResponse.json({ error: "runtime is not an agent runtime." }, { status: 400 });
  }
  const provider = str(body.provider, 128);
  const model = body.model == null ? "" : str(body.model, 256);
  const baseUrl = body.baseUrl == null ? "" : str(body.baseUrl, 2048);
  if (provider === null || model === null || baseUrl === null) {
    return NextResponse.json({ error: "provider, model and baseUrl must be strings of a sane length." }, { status: 400 });
  }
  try {
    const answer = await checkSpendGate({
      agentId,
      runtime,
      provider,
      model: model || undefined,
      baseUrl: baseUrl || undefined,
    });
    return NextResponse.json(
      // Only what the hook needs: whether the call may go, and the sentence
      // its chat shows when not. Nothing about the agent's caps or checks.
      answer.allowed ? { allowed: true } : { allowed: false, reason: answer.reason },
      { headers: NO_STORE },
    );
  } catch (err) {
    // The plugins let a call go when the gate cannot answer: a spend that
    // cannot be read is not a reason to stop an agent.
    const error = err instanceof Error ? err.message : String(err);
    console.error("[agent-spend] gate failed:", error);
    return NextResponse.json({ error: error.slice(0, 300) }, { status: 500, headers: NO_STORE });
  }
}
