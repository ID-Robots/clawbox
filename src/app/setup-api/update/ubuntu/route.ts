/**
 * Ubuntu's own package updates (src/lib/os-updates.ts).
 *
 *   GET                       what is waiting, what is running, how the last run ended
 *   POST {action: "check"}    refresh the list
 *   POST {action: "apply"}    install what is waiting
 *
 * OWNER ONLY, both halves, and starting one takes the owner's own browser
 * session: the agent's bearer never installs system packages.
 */
import { NextResponse } from "next/server";
import { auditActorOf, recordAudit } from "@/lib/audit-log";
import { resetFlight } from "@/lib/factory-reset";
import { osUpdateStatus, startOsUpdate } from "@/lib/os-updates";
import { hasOwnerSession } from "@/lib/owner-session";
import { requireSession } from "@/lib/route-auth";
import { isSameOriginRequest } from "@/lib/same-origin";
import { startWouldOverlapUpdate, updateOwned } from "@/lib/updater";

export const dynamic = "force-dynamic";

const refuse = (status: number, code: string, error: string) => NextResponse.json({ error, code }, { status });

export async function GET(request: Request) {
  const denied = await requireSession(request, { ownerOnly: true });
  if (denied) return denied;
  return NextResponse.json(await osUpdateStatus(), { headers: { "Cache-Control": "no-store" } });
}

export async function POST(request: Request) {
  if (!isSameOriginRequest(request)) {
    return refuse(403, "cross_origin", "This can only be done from this ClawBox's own pages.");
  }
  if (!(await hasOwnerSession(request))) {
    return refuse(403, "owner_only", "Updating Ubuntu needs the owner's signed-in browser session.");
  }
  const body = (await request.json().catch(() => null)) as { action?: unknown } | null;
  const action = body?.action;
  if (action !== "check" && action !== "apply") {
    return refuse(400, "bad_action", "action must be \"check\" or \"apply\"");
  }
  const who = await auditActorOf(request);
  // Asked once more after the await: nothing may come between that answer and the claim below.
  if ((await startWouldOverlapUpdate()) || updateOwned()) {
    return refuse(409, "clawbox_update", "A ClawBox update is running. Update Ubuntu when it has finished.");
  }
  // The reset ends in a reboot, which must not land inside a package install.
  if (resetFlight().running) {
    return refuse(409, "factory_reset", "A factory reset is running on this ClawBox.");
  }
  if (!startOsUpdate(action, who)) {
    return refuse(409, "running", "An Ubuntu update is already running.");
  }
  if (action === "apply") {
    await recordAudit({ event: "update_start", actor: who, detail: { ubuntu: true } }, request);
  }
  return NextResponse.json({ started: true });
}
