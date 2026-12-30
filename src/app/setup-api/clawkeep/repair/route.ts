import { NextResponse } from "next/server";

import { DEFAULT_REPAIR_DEPS, isRepairRunning, readLastRepair, runRepair } from "@/lib/gateway-repair";
import { hasOwnerSession } from "@/lib/owner-session";
import { isSameOriginRequest } from "@/lib/same-origin";

export const dynamic = "force-dynamic";

const NO_STORE = { "Cache-Control": "no-store" };

// GET /setup-api/clawkeep/repair — the ClawKeep app's "Repair now" card:
// whether a repair runs, whether this box can run one (OpenClaw only) and the
// last report (src/lib/gateway-repair.ts).
export async function GET() {
  try {
    const [lastRepair, repairAvailable] = await Promise.all([
      readLastRepair(),
      DEFAULT_REPAIR_DEPS.isOpenclaw().catch(() => false),
    ]);
    return NextResponse.json({ repairRunning: isRepairRunning(), repairAvailable, lastRepair }, { headers: NO_STORE });
  } catch (err) {
    return NextResponse.json(
      { error: err instanceof Error ? err.message : "Failed to read the repair status" },
      { status: 500, headers: NO_STORE },
    );
  }
}

/** The owner's own browser on this box's pages: other signed-in users, the agent's bearer and other sites are refused. */
async function refused(request: Request): Promise<NextResponse | null> {
  if (await hasOwnerSession(request) && isSameOriginRequest(request)) return null;
  return NextResponse.json(
    {
      error: "Repair needs the owner's signed-in browser session on this ClawBox's own pages.",
      code: "owner_only",
      kind: "owner_only",
    },
    { status: 403, headers: NO_STORE },
  );
}

// POST { action: "repair" } — "Repair now". Single-flight: a second press
// while one runs starts nothing and is answered `started: false`; one asked for
// during an update is refused.
export async function POST(request: Request) {
  const denied = await refused(request);
  if (denied) return denied;
  let action: unknown;
  try {
    action = ((await request.json()) as { action?: unknown })?.action;
  } catch {
    action = undefined;
  }
  if (action === "repair") {
    const { started, updateRunning } = runRepair("owner");
    if (await updateRunning) {
      return NextResponse.json(
        { error: "An update is running on this ClawBox. Wait for it to finish, then try again.", code: "update_in_progress" },
        { status: 409, headers: NO_STORE },
      );
    }
    return NextResponse.json({ started, running: true }, { status: started ? 202 : 200, headers: NO_STORE });
  }
  return NextResponse.json({ error: "Unknown action", code: "invalid_action" }, { status: 400, headers: NO_STORE });
}
