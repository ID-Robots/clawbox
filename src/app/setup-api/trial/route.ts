import { NextResponse, type NextRequest } from "next/server";
import { GET as unknownPathGET } from "@/app/[...gateway]/route";
import { isLiveBackgroundTask, listBackgroundTasks } from "@/lib/background-tasks";
import { PROVIDER_SIGN_IN_KIND } from "@/lib/background-task-kinds";
import { get } from "@/lib/config-store";
import { requireSession } from "@/lib/route-auth";
import { settingsJobMetaOf } from "@/lib/settings-jobs";
import { isTrialBox, trialPasswordPending } from "@/lib/trial";
import type { TrialClawaiState } from "@/lib/trial-client";

export const dynamic = "force-dynamic";

/**
 * The claim's ClawBox AI setup (TASK-3377), read off the box as it stands —
 * the apply route records nothing for it: a ClawBox AI sign-in task still
 * running (the claim's, `startProviderSignInTask`) is `starting`; a stored
 * token with none running is `ready`; the newest such task failed and left no
 * token is `failed`; anything else is `none`.
 */
async function claimClawaiState(): Promise<TrialClawaiState> {
  const tasks = listBackgroundTasks({ kind: PROVIDER_SIGN_IN_KIND })
    .filter((task) => settingsJobMetaOf(task)?.subject === "clawai");
  if (tasks.some((task) => isLiveBackgroundTask(task))) return "starting";
  const token = await get("clawai_token").catch(() => undefined);
  if (typeof token === "string" && token.trim()) return "ready";
  const newest = tasks[0];
  return newest && (newest.state === "failed" || newest.state === "interrupted") ? "failed" : "none";
}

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
