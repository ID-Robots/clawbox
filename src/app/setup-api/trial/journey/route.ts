import { NextResponse, type NextRequest } from "next/server";
import { GET as unknownPathGET } from "@/app/[...gateway]/route";
import { requireSession } from "@/lib/route-auth";
import { isSameOriginRequest } from "@/lib/same-origin";
import { isTrialBox, recordTrialDesktopEvent } from "@/lib/trial";

export const dynamic = "force-dynamic";

/**
 * POST /setup-api/trial/journey `{event: "desktop"}` — the trial owner's first
 * desktop render, left once for the pool agent, which reports it to the
 * portal with the VM's bearer (TASK-3117, src/lib/trial.ts
 * `recordTrialDesktopEvent`).
 */
// Without /etc/clawbox/trial.env this path is not there: every method answers
// as it did before the route existed — GET through the catch-all that answered
// it then, any other method with Next's bare 405.
export async function GET(request: NextRequest) {
  return unknownPathGET(request);
}

export async function POST(request: Request) {
  if (!(await isTrialBox())) return new Response(null, { status: 405 });
  if (!isSameOriginRequest(request)) {
    return NextResponse.json({ error: "This can only be done from this ClawBox's own pages.", code: "cross_origin" }, { status: 403 });
  }
  const unauthorized = await requireSession(request, { ownerOnly: true });
  if (unauthorized) return unauthorized;
  let event: unknown = null;
  try {
    event = (await request.json() as { event?: unknown } | null)?.event ?? null;
  } catch {
    // below
  }
  if (event !== "desktop") return NextResponse.json({ ok: false, code: "unknown_event" }, { status: 400 });
  const result = await recordTrialDesktopEvent();
  if (result === "not_trial") return NextResponse.json({ ok: false, code: "not_trial" }, { status: 404 });
  return NextResponse.json({ ok: result !== "failed", result });
}
