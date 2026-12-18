import { NextResponse } from "next/server";
import { parseCapsSave } from "@/lib/agent-spend-caps";
import { capsWithState, saveAgentCaps } from "@/lib/agent-spend-caps-server";
import { requireSession } from "@/lib/route-auth";
import { isSameOriginRequest } from "@/lib/same-origin";

export const dynamic = "force-dynamic";

const NO_STORE = { "Cache-Control": "no-store" };

/**
 * /setup-api/ai-models/spend-caps — each agent's daily and monthly caps
 * (TASK-3706): credits for ClawBox AI, USD for models on the owner's own keys.
 * The owner's alone. Rules: src/lib/agent-spend-caps.ts.
 *
 * GET → `{ runtime, caps: { [agentId]: caps }, checks: { [agentId]: CapCheck[] } }`
 *   for the active runtime; an agent with no cap is not listed.
 * PUT `{ agentId, caps: { dailyUsd, monthlyUsd, dailyCredits, monthlyCredits } }`
 *   (each a number above 0, or null for none; all null removes the agent's
 *   caps) → `{ ok: true, runtime, caps, checks }` as GET answers after the save;
 *   `runtime` is always the runtime the caps were written to.
 */
export async function GET(request: Request): Promise<NextResponse> {
  const denied = await requireSession(request, { ownerOnly: true });
  if (denied) return denied;
  try {
    return NextResponse.json(await capsWithState(), { headers: NO_STORE });
  } catch (err) {
    const error = err instanceof Error ? err.message : String(err);
    return NextResponse.json({ error: error.slice(0, 300) }, { status: 500, headers: NO_STORE });
  }
}

export async function PUT(request: Request): Promise<NextResponse> {
  const denied = await requireSession(request, { ownerOnly: true });
  if (denied) return denied;
  if (!isSameOriginRequest(request)) {
    return NextResponse.json({ error: "This can only be done from this ClawBox's own pages.", code: "cross_origin" }, { status: 403 });
  }
  let body: unknown;
  try {
    body = await request.json();
  } catch {
    return NextResponse.json({ error: "The body must be JSON." }, { status: 400 });
  }
  const save = parseCapsSave(body);
  if (!save.ok) return NextResponse.json({ error: save.error }, { status: 400 });
  let saved: Awaited<ReturnType<typeof saveAgentCaps>>;
  try {
    saved = await saveAgentCaps(save.agentId, save.caps);
  } catch (err) {
    const error = err instanceof Error ? err.message : String(err);
    return NextResponse.json({ error: `The caps could not be saved: ${error.slice(0, 200)}` }, { status: 500 });
  }
  console.log(`[agent-spend] caps of agent ${save.agentId} saved: ${JSON.stringify(save.caps)}`);
  try {
    // `runtime` is the one the caps were WRITTEN to: the card compares it with
    // the runtime it showed, so a harness switched meanwhile is never reported
    // as a save of the caps on screen.
    const now = await capsWithState();
    const after = now.runtime === saved.runtime ? now : { ...saved, checks: {} };
    return NextResponse.json({ ok: true, ...after }, { headers: NO_STORE });
  } catch {
    // Saved; only the spend beside it could not be read just now.
    return NextResponse.json({ ok: true, ...saved, checks: {} }, { headers: NO_STORE });
  }
}
