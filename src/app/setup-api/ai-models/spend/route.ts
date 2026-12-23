import { NextResponse } from "next/server";
import { readAgentSpend } from "@/lib/agent-spend-server";
import { requireSession } from "@/lib/route-auth";

export const dynamic = "force-dynamic";

const NO_STORE = { "Cache-Control": "no-store" };

/**
 * GET /setup-api/ai-models/spend — what each agent of the active runtime spent
 * today and this month, per model, in the box's time zone (TASK-3707), for
 * Settings → AI Providers → Spend per agent. The owner's alone.
 *
 * `usd` / `credits` of `null` mean NOT MEASURED, never zero: see
 * src/lib/agent-spend.ts for what is measured and how.
 *
 * Always 200 for the owner: `{ available: true, report }`, or
 * `{ available: false, reason: "unreadable", error }` when the runtime's record
 * could not be read at all.
 */
export async function GET(request: Request): Promise<NextResponse> {
  const denied = await requireSession(request, { ownerOnly: true });
  if (denied) return denied;
  try {
    const report = await readAgentSpend();
    return NextResponse.json({ available: true, report }, { headers: NO_STORE });
  } catch (err) {
    const error = err instanceof Error ? err.message : String(err);
    console.error("[agent-spend] could not read the spend:", error);
    return NextResponse.json({ available: false, reason: "unreadable", error: error.slice(0, 300) }, { headers: NO_STORE });
  }
}
