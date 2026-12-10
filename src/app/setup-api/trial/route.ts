import { NextResponse, type NextRequest } from "next/server";
import { GET as unknownPathGET } from "@/app/[...gateway]/route";
import { requireSession } from "@/lib/route-auth";
import { isTrialBox, trialPasswordPending } from "@/lib/trial";
import { claimClawaiState } from "@/lib/trial-clawai-state";

export const dynamic = "force-dynamic";

/**
 * GET /setup-api/trial — the owner's view of a trial VM (TASK-3117): whether
 * they have yet to choose a password of their own, and whether the claim's
 * ClawBox AI is ready for the chat (`clawai`). The desktop and Settings ask
 * only in a browser the trial link signed in, the chat only on a box that
 * `/setup-api/users/me` called a trial (src/lib/trial-client.ts).
 */
export async function GET(request: NextRequest) {
  // Without /etc/clawbox/trial.env the path is not there: it answers through
  // the catch-all that answered it before the route existed.
  if (!(await isTrialBox())) return unknownPathGET(request);
  const unauthorized = await requireSession(request, { ownerOnly: true });
  if (unauthorized) return unauthorized;
  return NextResponse.json(
    { trial: true, passwordPending: await trialPasswordPending(), clawai: await claimClawaiState() },
    { headers: { "Cache-Control": "no-store" } },
  );
}
