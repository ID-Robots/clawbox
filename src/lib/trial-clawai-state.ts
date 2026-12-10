/**
 * The claim's ClawBox AI setup on a trial VM (TASK-3377), shared by the trial
 * status route and the Coding Agent's readiness (TASK-3379). SERVER ONLY.
 */
import { isLiveBackgroundTask, listBackgroundTasks } from "@/lib/background-tasks";
import { PROVIDER_SIGN_IN_KIND } from "@/lib/background-task-kinds";
import { get } from "@/lib/config-store";
import { settingsJobMetaOf } from "@/lib/settings-jobs";
import type { TrialClawaiState } from "@/lib/trial-client";

/**
 * The claim's ClawBox AI setup (TASK-3377), read off the box as it stands —
 * the apply route records nothing for it: a ClawBox AI sign-in task still
 * running (the claim's, `startProviderSignInTask`) is `starting`; a stored
 * token with none running is `ready`; the newest such task failed and left no
 * token is `failed`; anything else is `none`.
 */
export async function claimClawaiState(): Promise<TrialClawaiState> {
  const tasks = listBackgroundTasks({ kind: PROVIDER_SIGN_IN_KIND })
    .filter((task) => settingsJobMetaOf(task)?.subject === "clawai");
  if (tasks.some((task) => isLiveBackgroundTask(task))) return "starting";
  const token = await get("clawai_token").catch(() => undefined);
  if (typeof token === "string" && token.trim()) return "ready";
  const newest = tasks[0];
  return newest && (newest.state === "failed" || newest.state === "interrupted") ? "failed" : "none";
}
