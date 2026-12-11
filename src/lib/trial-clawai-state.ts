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
 * a ClawBox AI sign-in task still running (the claim's,
 * `startProviderSignInTask`), or the apply route waiting for another
 * provider change to end before it, is `starting`; a stored
 * token with none running is `ready`; the newest such task failed and left no
 * token is `failed`; anything else is `none`.
 */
/** Set (to the claim id) while the apply route waits for another provider change to end before the claim's sign-in. */
export const TRIAL_CLAWAI_QUEUE_KEY = Symbol.for("clawbox.trial.clawaiQueued");

export async function claimClawaiState(): Promise<TrialClawaiState> {
  const tasks = listBackgroundTasks({ kind: PROVIDER_SIGN_IN_KIND })
    .filter((task) => settingsJobMetaOf(task)?.subject === "clawai");
  if (tasks.some((task) => isLiveBackgroundTask(task))) return "starting";
  if ((globalThis as unknown as Record<symbol, unknown>)[TRIAL_CLAWAI_QUEUE_KEY]) return "starting";
  const token = await get("clawai_token").catch(() => undefined);
  if (typeof token === "string" && token.trim()) return "ready";
  const newest = tasks[0];
  return newest && (newest.state === "failed" || newest.state === "interrupted") ? "failed" : "none";
}
